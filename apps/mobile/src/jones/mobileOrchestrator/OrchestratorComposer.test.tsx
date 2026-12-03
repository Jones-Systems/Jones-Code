import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import {
  act,
  createContext,
  useContext,
  useImperativeHandle,
  useState,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { DraftComposerAttachment } from "../../lib/composerImages";
import type { ComposerEditorProps } from "../../native/T3ComposerEditor.types";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { makeRawThreadShell } from "../../test-fixtures";
import { orchestratorDraftKey, orchestratorRecoveryDraftKey } from "./draft";
import { MobileOrchestratorScreen } from "./MobileOrchestratorScreen";

type SwipeEnd = (event: { translationX: number; translationY: number }, success: boolean) => void;

const mocks = vi.hoisted(() => ({
  dismiss: vi.fn(),
  blur: vi.fn(),
  focus: vi.fn(),
  dispatch: vi.fn(),
  flushPendingInput: vi.fn(async () => {}),
  storeRequest: vi.fn(async () => {}),
  keyboardShowing: false,
  screenFocused: true,
  drag: undefined as (() => void) | undefined,
  swipeEnd: undefined as SwipeEnd | undefined,
}));
const screenState = createContext({ keyboardShowing: false, screenFocused: true });

const target = { environmentId: EnvironmentId.make("vps"), threadId: ThreadId.make("dispatcher") };
const thread = presentThreadShell(
  target.environmentId,
  makeRawThreadShell({ id: target.threadId, title: "Dispatcher" }),
);
const draftKey = orchestratorDraftKey(target);
const recoveryKey = orchestratorRecoveryDraftKey(target);
const text = "First line\nSecond line";
const image: DraftComposerAttachment = {
  id: "paste-1",
  type: "image",
  name: "pasted.png",
  mimeType: "image/png",
  sizeBytes: 16,
  previewUri: "file:///fixture/paste-1.png",
};
const emptyDraft = { text: "", attachments: [] };
const drafts: Record<string, { text: string; attachments: DraftComposerAttachment[] }> = {};
function readDraft(key: string | null) {
  return (key && drafts[key]) || emptyDraft;
}

function Host({ children }: { children?: ReactNode }) {
  return <div>{children}</div>;
}

function Pressable({
  children,
  accessibilityLabel,
  disabled,
  onPress,
}: {
  children?: ReactNode;
  accessibilityLabel?: string;
  disabled?: boolean;
  onPress?: () => void;
}) {
  if (!accessibilityLabel) {
    return (
      <div data-outside="" onClick={onPress}>
        {children}
      </div>
    );
  }
  return (
    <button
      aria-label={accessibilityLabel}
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation();
        onPress?.();
      }}
    >
      {children}
    </button>
  );
}

vi.mock("react-native", () => ({
  Keyboard: { dismiss: mocks.dismiss },
  Platform: { OS: "ios" },
  Pressable,
  StyleSheet: { create: (styles: unknown) => styles },
  View: Host,
  useWindowDimensions: () => ({ height: 667 }),
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: Host },
  FadeIn: { duration: () => undefined },
  useAnimatedStyle: () => ({}),
  useReducedMotion: () => true,
}));
vi.mock("react-native-gesture-handler", () => ({
  GestureDetector: ({ children }: { children: ReactNode }) => <div data-chrome="">{children}</div>,
  Gesture: {
    Pan: () => {
      const pan = {
        enabled: () => pan,
        runOnJS: () => pan,
        activeOffsetY: () => pan,
        failOffsetX: () => pan,
        maxPointers: () => pan,
        onEnd: (end: SwipeEnd) => {
          mocks.swipeEnd = end;
          return pan;
        },
      };
      return pan;
    },
  },
}));
vi.mock("react-native-keyboard-controller", () => ({
  useKeyboardState: () => (useContext(screenState).keyboardShowing ? 320 : 0),
  useReanimatedKeyboardAnimation: () => ({ height: { value: 0 } }),
}));
vi.mock("../../features/keyboard/useSoftKeyboardShowing", () => ({
  useSoftKeyboardShowing: () => useContext(screenState).keyboardShowing,
}));
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => useContext(screenState).screenFocused,
  useNavigation: () => ({ dispatch: mocks.dispatch }),
  StackActions: { push: (name: string, params: unknown) => ({ name, params }) },
}));
vi.mock("@effect/atom-react", () => ({
  useAtom: () => useState("compose"),
  useAtomValue: (read: () => unknown, select?: (value: unknown) => unknown) =>
    select ? select(read()) : read(),
}));
vi.mock("@legendapp/list/react-native", () => ({ LegendList: Host }));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaProvider: Host, SafeAreaView: Host }));
vi.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Host }));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ scale: 1, smallIconSize: 16 }),
}));
vi.mock("../../components/ui/FilePreviewModal", () => ({ FilePreviewModal: () => null }));
vi.mock("../../components/ui/EmptyState", () => ({ EmptyState: () => null }));
vi.mock("../../components/ui/Notice", () => ({ Notice: () => null }));
vi.mock("../../components/ui/useControlTheme", () => ({ useControlTheme: () => ({}) }));
vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({
    children,
    alwaysBounceVertical,
    contentContainerStyle,
    keyboardDismissMode,
    keyboardShouldPersistTaps,
    onScrollBeginDrag,
  }: {
    children: ReactNode;
    alwaysBounceVertical?: boolean;
    contentContainerStyle?: { flexGrow?: number };
    keyboardDismissMode?: string;
    keyboardShouldPersistTaps?: string;
    onScrollBeginDrag?: () => void;
  }) => {
    mocks.drag = onScrollBeginDrag;
    return (
      <div
        data-scroll=""
        data-bounces={alwaysBounceVertical}
        data-fill={contentContainerStyle?.flexGrow}
        data-dismiss-mode={keyboardDismissMode}
        data-taps={keyboardShouldPersistTaps}
      >
        {children}
      </div>
    );
  },
}));
vi.mock("../../components/ui/SegmentedControl", () => ({
  SegmentedControl: ({
    options,
    onSelect,
  }: {
    options: { value: string; label: string }[];
    onSelect: (value: string) => void;
  }) =>
    options.map(({ value, label }) => (
      <button key={value} onClick={() => onSelect(value)} aria-label={label} />
    )),
}));
vi.mock("../../components/EnvironmentMachineSymbol", () => ({
  EnvironmentMachineSymbol: () => null,
}));
vi.mock("../../components/ProjectFavicon", () => ({ ProjectFavicon: () => null }));
vi.mock("../../components/ComposerSurface", () => ({ ComposerSurface: Host }));
vi.mock("../../components/ComposerAttachmentStrip", () => ({
  ComposerAttachmentStrip: ({ attachments }: { attachments: DraftComposerAttachment[] }) =>
    attachments.map(({ id, name }) => <span key={id}>{name}</span>),
}));
vi.mock("../../features/connection/useRetryEnvironment", () => ({
  useRetryEnvironment: () => vi.fn(),
}));
vi.mock("../../features/home/thread-swipe-actions", () => ({
  SwipeableScrollGateProvider: Host,
  useSwipeableScrollGate: () => ({ swipeEnabled: false, scrollGateHandlers: {} }),
}));
vi.mock("../../features/layout/workspace/WorkspaceTabsContext", () => ({
  // Native retained tabs intentionally report their own pinned tab as the selected tab.
  useWorkspaceTabs: () => ({ state: { selectedTab: "orchestrator" }, bottomClearance: 110 }),
}));
vi.mock("../../features/voice-input/ComposerDictationControl", () => ({
  ComposerDictationError: () => null,
  ComposerDictationStartAction: () => <button aria-label="Dictate" />,
}));
vi.mock("../../features/voice-input/useVoiceInputController", () => ({
  useVoiceInputController: () => ({ state: { phase: "idle" } }),
}));
vi.mock("../../features/threads/useSubmitAfterNativeImages", () => ({
  useSubmitAfterNativeImages: () => ({ deferSend: () => false }),
}));
vi.mock("../../native/T3ComposerEditor", () => ({
  ComposerEditor: (props: ComposerEditorProps) => {
    useImperativeHandle(props.ref, () => ({
      focus: mocks.focus,
      blur: () => {
        mocks.blur();
        props.onBlur?.();
      },
      flushPendingInput: mocks.flushPendingInput,
      setSelection: () => {},
    }));
    return (
      <textarea
        data-autofocus={Boolean(props.autoFocus)}
        onFocus={props.onFocus}
        onBlur={props.onBlur}
        value={props.value}
        readOnly
      />
    );
  },
}));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: { get: () => thread } }));
vi.mock("../../state/composer-attachment-uploads", () => ({
  composerAttachmentUploadsAtom: () => ({}),
}));
vi.mock("../../state/entities", () => ({
  useProject: () => undefined,
  useThreadShell: () => thread,
}));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: () => AsyncResult.success({ mobileOrchestratorTarget: target }),
  saveMobilePreferences: vi.fn(),
}));
vi.mock("../../state/presentation", () => ({ useEnvironmentPresentation: () => ({}) }));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({}) }));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
  useEnvironmentScopeDenied: () => false,
  useEnvironmentsWithScope: () => new Set(),
}));
vi.mock("../../state/thread-composer-error", () => ({
  clearThreadComposerError: vi.fn(),
  threadComposerErrorsAtom: () => ({}),
}));
vi.mock("../../state/thread-outbox", () => ({ threadOutboxRevision: vi.fn() }));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: { threadShellAtom: vi.fn() },
  startOpeningEnvironmentThread: vi.fn(),
  threadFamilies: {},
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/use-composer-drafts", () => ({
  composerDraftsAtom: () => drafts,
  composerDraftsLoadedAtom: () => true,
  getComposerDraftSnapshot: readDraft,
  useComposerDraft: readDraft,
  useComposerDraftResetGeneration: () => () => 0,
  useComposerDraftSelection: () => undefined,
  useComposerDraftSettings: () => ({}),
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useSavedRemoteConnections: () => ({ savedConnectionsById: {} }),
  useRemoteEnvironmentRuntime: () => ({
    connectionState: "connected",
    serverConfig: { providers: [], environment: { capabilities: { workstreamsPersonal: true } } },
  }),
}));
vi.mock("../../state/use-thread-outbox", () => ({
  dispatchingQueuedMessageIdsAtom: () => ({}),
  useThreadOutboxMessages: () => ({}),
}));
vi.mock("../../state/workspace", () => ({
  useWorkspaceState: () => ({ environments: [], state: { hasConnections: true } }),
}));
vi.mock("../../lib/composerAttachmentUploadQueue", () => ({
  composerAttachmentUploadBlockReason: () => null,
  composerAttachmentUploadKey: (id: string) => id,
}));
vi.mock("../../lib/composerImages", () => ({
  composerStripAttachments: (attachments: unknown) => attachments,
}));
vi.mock("../../lib/composerImageGallery", () => ({ composerImageGallery: vi.fn() }));
vi.mock("../../lib/modelOptions", () => ({
  isModelSelectionUnavailable: () => false,
  serverConfigForCwd: (config: unknown) => config,
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "fixture-id" }));
vi.mock("../modelOptions/QuickModelOptions", () => ({ isQuickModelOption: () => false }));
vi.mock("./DispatcherReceipt", () => ({ DispatcherReceipt: () => null }));
vi.mock("./OrchestratorAnswerNotice", () => ({ OrchestratorAnswerNotice: () => null }));
vi.mock("./useOrchestratorAnswers", () => ({ useOrchestratorAnswers: () => ({ notices: [] }) }));
vi.mock("./OrchestratorHiddenShelf", () => ({ OrchestratorHiddenShelf: () => null }));
vi.mock("./OrchestratorSwipeRow", () => ({ OrchestratorSwipeRow: () => null }));
vi.mock("./draftSubmission", () => ({ storeOrchestratorRequest: mocks.storeRequest }));
vi.mock("./pastedImages", () => ({ attachOrchestratorPastedImages: vi.fn() }));
vi.mock("./useDispatcherClarification", () => ({
  useDispatcherClarification: () => ({ active: null, draftKey: null, pending: [] }),
}));
vi.mock("./useOrchestratorQueues", () => ({
  orchestratorViewAtom: {},
  useOrchestratorQueues: () => ({
    threads: [thread],
    queues: { done: { visible: [], hidden: [] }, input: { visible: [], hidden: [] } },
  }),
}));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  mocks.keyboardShowing = false;
  mocks.screenFocused = true;
  mocks.drag = undefined;
  mocks.swipeEnd = undefined;
  delete drafts[draftKey];
  delete drafts[recoveryKey];
});
afterEach(() => vi.unstubAllGlobals());

function mountScreen() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (active = true) =>
    act(() =>
      root.render(
        <NativeWorkspaceTabActivityContext value={{ active, isActive: () => active }}>
          <screenState.Provider
            value={{ keyboardShowing: mocks.keyboardShowing, screenFocused: mocks.screenFocused }}
          >
            <MobileOrchestratorScreen />
          </screenState.Provider>
        </NativeWorkspaceTabActivityContext>,
      ),
    );
  render();
  return {
    render,
    container,
    editor: () => container.querySelector("textarea")!,
    hide: () => container.querySelector<HTMLButtonElement>('[aria-label="Hide keyboard"]'),
    sends: () => Array.from(container.querySelectorAll<HTMLButtonElement>('[aria-label="Send"]')),
    [Symbol.dispose]: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

describe("Orchestrator keyboard dismissal", () => {
  it("shows Hide keyboard on editor focus and keeps both Send buttons disabled for an empty draft", () => {
    using screen = mountScreen();
    expect(screen.hide()).toBeNull();
    expect(screen.sends().map((send) => send.disabled)).toEqual([true, true]);

    act(() => screen.editor().focus());
    act(() => screen.hide()!.click());

    expect(mocks.blur).toHaveBeenCalledOnce();
    expect(mocks.dismiss).toHaveBeenCalledOnce();
    expect(screen.hide()).toBeNull();
    expect(screen.editor().value).toBe("");
    expect(screen.sends().map((send) => send.disabled)).toEqual([true, true]);
    act(() => screen.sends().forEach((send) => send.click()));
    expect(mocks.storeRequest).not.toHaveBeenCalled();
  });

  it.each([0, 1])(
    "preserves a multiline draft and pasted image before Send button %i",
    async (index) => {
      drafts[draftKey] = { text, attachments: [image] };
      mocks.keyboardShowing = true;
      using screen = mountScreen();

      expect(screen.sends().map((send) => send.disabled)).toEqual([false, false]);
      act(() => screen.hide()!.click());
      expect(mocks.blur).toHaveBeenCalledOnce();
      expect(mocks.dismiss).toHaveBeenCalledOnce();
      mocks.keyboardShowing = false;
      screen.render();
      expect(screen.hide()).toBeNull();
      expect(screen.editor().value).toBe(text);
      expect(screen.container.textContent).toContain(image.name);
      expect(drafts[draftKey]).toEqual({ text, attachments: [image] });
      expect(mocks.storeRequest).not.toHaveBeenCalled();

      await act(async () => screen.sends()[index]!.click());
      expect(mocks.flushPendingInput).toHaveBeenCalledOnce();
      expect(mocks.storeRequest).toHaveBeenCalledExactlyOnceWith(
        draftKey,
        text,
        expect.objectContaining({ attachments: [image], fromOrchestrator: true }),
      );
    },
  );

  it("dismisses on an outside tap, an upper drag, or a downward swipe confined to the dock", () => {
    mocks.keyboardShowing = true;
    using screen = mountScreen();
    const scroll = screen.container.querySelector<HTMLElement>("[data-scroll]")!;
    expect(scroll.dataset).toMatchObject({
      bounces: "true",
      dismissMode: "on-drag",
      taps: "always",
      fill: "1",
    });
    expect(screen.editor().closest("[data-chrome]")).toBeNull();
    expect(screen.hide()!.closest("[data-chrome]")).not.toBeNull();

    act(() => scroll.querySelector<HTMLElement>("[data-outside]")!.click());
    act(() => mocks.drag!());
    act(() => {
      mocks.swipeEnd!({ translationX: 0, translationY: -45 }, true);
      mocks.swipeEnd!({ translationX: 0, translationY: 45 }, false);
      mocks.swipeEnd!({ translationX: 60, translationY: 35 }, true);
    });
    expect(mocks.dismiss).toHaveBeenCalledTimes(2);
    act(() => mocks.swipeEnd!({ translationX: 3, translationY: 42 }, true));
    expect(mocks.dismiss).toHaveBeenCalledTimes(3);
    expect(mocks.blur).toHaveBeenCalledTimes(3);
  });

  it.each(["tab", "route", "queue"])(
    "blurs on leaving through the %s and keeps the recovered draft on return",
    (exit) => {
      drafts[recoveryKey] = { text, attachments: [image] };
      using screen = mountScreen();
      expect(screen.editor().dataset.autofocus).toBe("false");
      act(() => screen.editor().focus());
      expect(screen.hide()).not.toBeNull();

      if (exit === "tab") screen.render(false);
      if (exit === "route") {
        mocks.screenFocused = false;
        screen.render();
      }
      if (exit === "queue") {
        act(() =>
          screen.container.querySelector<HTMLButtonElement>('[aria-label="Done 0"]')!.click(),
        );
      }
      expect(mocks.blur).toHaveBeenCalledOnce();
      expect(mocks.dismiss).toHaveBeenCalled();
      expect(screen.hide()).toBeNull();

      mocks.screenFocused = true;
      screen.render();
      if (exit === "queue") {
        act(() =>
          screen.container.querySelector<HTMLButtonElement>('[aria-label="Composer"]')!.click(),
        );
      }
      expect(screen.editor().dataset.autofocus).toBe("false");
      expect(screen.hide()).toBeNull();
      expect(mocks.focus).not.toHaveBeenCalled();
      expect(screen.editor().value).toBe(text);
      expect(screen.container.textContent).toContain(image.name);
    },
  );

  it("opens the model picker on its first tap with the keyboard open", () => {
    mocks.keyboardShowing = true;
    using screen = mountScreen();
    act(() =>
      screen.container
        .querySelector<HTMLButtonElement>('[aria-label="Choose dispatcher model"]')!
        .click(),
    );
    expect(mocks.blur).toHaveBeenCalledOnce();
    expect(mocks.dismiss).toHaveBeenCalledOnce();
    expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: "ThreadSettingsSheet" }),
    );
  });
});
