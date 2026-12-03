import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  RunId,
  RuntimeRequestId,
  TurnItemId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  ProjectId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import {
  act,
  createContext,
  useContext,
  useImperativeHandle,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { DraftComposerAttachment } from "../../lib/composerImages";
import type { ComposerEditorProps } from "../../native/T3ComposerEditor.types";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { makeRawThreadShell } from "../../test-fixtures";
import {
  orchestratorDraftKey,
  orchestratorRecoveryDraftKey,
  orchestratorRequest,
  UNASSIGNED_ORCHESTRATOR_DRAFT,
} from "./draft";
import type { ComposerDraft } from "../../state/use-composer-drafts";
import type { QueuedThreadMessage } from "../../state/thread-outbox-model";
import type { AnswerNotice } from "./answerNotices";
import type { DispatcherRecovery } from "./dispatcherFailure";
import { MobileOrchestratorScreen } from "./MobileOrchestratorScreen";
import { clarificationDraftKey } from "./requestRecovery";

type SwipeEnd = (event: { translationX: number; translationY: number }, success: boolean) => void;

const mocks = vi.hoisted(() => ({
  dismiss: vi.fn(),
  blur: vi.fn(),
  focus: vi.fn(),
  dispatch: vi.fn(),
  flushPendingInput: vi.fn(async () => {}),
  storeRequest: vi.fn(async () => {}),
  create: vi.fn(),
  prepare: vi.fn(),
  dispatchPrepared: vi.fn(),
  respond: vi.fn(),
  canOperate: true,
  origin: undefined as DispatcherFixture | undefined,
  savePreferences: vi.fn(),
  assignDraft: vi.fn(),
  blocked: false,
  savedTarget: undefined as ScopedThreadRef | undefined,
  recoveries: [] as readonly DispatcherRecovery[],
  answers: [] as readonly AnswerNotice[],
  outbox: {} as Record<string, readonly QueuedThreadMessage[]>,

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
const newTarget = { environmentId: target.environmentId, threadId: ThreadId.make("fixture-id") };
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
const drafts: Record<string, ComposerDraft> = {};
const draftListeners = new Set<() => void>();
function readDraft(key: string | null) {
  return (key && drafts[key]) || emptyDraft;
}

type DispatcherFixture = {
  runs: readonly (OrchestrationV2Run | Pick<OrchestrationV2Run, "id" | "userMessageId">)[];
  turnItems: readonly OrchestrationV2TurnItem[];
  runtimeRequests?: readonly OrchestrationV2RuntimeRequest[];
  messages?: readonly Pick<
    OrchestrationV2ConversationMessage,
    "id" | "threadId" | "role" | "creationSource" | "text"
  >[];
};

function subscribeDrafts(listener: () => void) {
  draftListeners.add(listener);
  return () => draftListeners.delete(listener);
}

function Host({ children }: { children?: ReactNode }) {
  return <div>{children}</div>;
}

function Pressable({
  children,
  accessibilityLabel,
  accessibilityRole,
  disabled,
  onPress,
}: {
  children?: ReactNode;
  accessibilityLabel?: string;
  accessibilityRole?: string;
  disabled?: boolean;
  onPress?: () => void;
}) {
  if (!accessibilityLabel && accessibilityRole !== "button") {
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
  Modal: ({ children, presentationStyle }: { children: ReactNode; presentationStyle?: string }) => (
    <div data-presentation={presentationStyle}>{children}</div>
  ),
  TextInput: () => null,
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
  KeyboardAvoidingView: Host,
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
vi.mock("../../components/ui/AppText", () => ({
  AppText: Host,
  AppTextInput: ({
    accessibilityLabel,
    editable,
    value,
    onChangeText,
  }: {
    accessibilityLabel: string;
    editable: boolean;
    value: string;
    onChangeText: (value: string) => void;
  }) => (
    <textarea
      aria-label={accessibilityLabel}
      readOnly={!editable}
      value={value}
      onInput={(event) => onChangeText(event.currentTarget.value)}
      onChange={() => {}}
    />
  ),
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ scale: 1, smallIconSize: 16 }),
}));
vi.mock("../../components/ui/FilePreviewModal", () => ({ FilePreviewModal: () => null }));
vi.mock("../../components/ui/EmptyState", () => ({ EmptyState: () => null }));
vi.mock("../../components/ui/Notice", () => ({
  Notice: ({ message }: { message: string }) => <div role="status">{message}</div>,
}));
vi.mock("../../components/ui/useControlTheme", () => ({ useControlTheme: () => ({ colors: {} }) }));
vi.mock("../../features/files/FileMarkdownPreview", () => ({
  useMarkdownPreviewStyles: () => ({ nativeTextStyle: {} }),
}));
vi.mock("../../native/SelectableMarkdownText", () => ({
  SelectableMarkdownText: ({ markdown }: { markdown: string }) => <div>{markdown}</div>,
}));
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
    if (onScrollBeginDrag) mocks.drag = onScrollBeginDrag;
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
function threadDetail() {
  return {
    data: mocks.origin
      ? Option.some({
          thread: { id: target.threadId },
          messages: [],
          runtimeRequests: [],
          visibleTurnItems: [],
          ...mocks.origin,
        })
      : Option.none(),
    status: mocks.origin ? "live" : "empty",
    history: { hasMoreHistory: false, loading: false, error: null },
  };
}

vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: { get: (atom: unknown) => (atom === "origin-detail" ? threadDetail() : thread) },
}));
vi.mock("../../state/composer-attachment-uploads", () => ({
  composerAttachmentUploadsAtom: () => ({}),
}));
vi.mock("../../state/entities", () => ({
  useProject: () => undefined,
  useThreadShell: (ref: ScopedThreadRef | null) =>
    ref
      ? presentThreadShell(
          ref.environmentId,
          makeRawThreadShell({
            id: ref.threadId,
            title: ref.threadId === newTarget.threadId ? "Fresh dispatcher" : "Dispatcher",
            threadMessagesBlocked: mocks.blocked,
          }),
        )
      : null,
}));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: () =>
    AsyncResult.success({
      mobileOrchestratorTarget: mocks.savedTarget,
      mobileDispatcherRecoveries: mocks.recoveries,
    }),
  saveMobilePreferences: mocks.savePreferences,
}));
vi.mock("../../state/presentation", () => ({ useEnvironmentPresentation: () => ({}) }));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({}) }));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => mocks.canOperate,
  useEnvironmentScope: () => mocks.canOperate,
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
  threadEnvironment: {
    create: mocks.create,
    prepareTurn: mocks.prepare,
    dispatchPreparedTurn: mocks.dispatchPrepared,
    respondToUserInput: mocks.respond,
  },
  environmentThreadDetails: { stateAtom: () => "origin-detail" },
  useEnvironmentThread: (environmentId: string | null, threadId: string | null) =>
    environmentId === target.environmentId && threadId === target.threadId
      ? threadDetail()
      : { ...threadDetail(), data: Option.none(), status: "empty" },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: (fn: unknown) => fn }));
vi.mock("../../state/use-composer-drafts", () => ({
  assignOrchestratorDraft: mocks.assignDraft,
  flushComposerDrafts: async () => {},
  composerDraftsAtom: () => drafts,
  composerDraftsLoadedAtom: () => true,
  getComposerDraftSnapshot: readDraft,
  clearComposerDraft: (key: string) => {
    delete drafts[key];
    for (const listener of draftListeners) listener();
  },
  setComposerDraftText: (key: string, value: string) => {
    drafts[key] = { ...readDraft(key), text: value };
    for (const listener of draftListeners) listener();
  },
  useComposerDraft: (key: string | null) =>
    useSyncExternalStore(subscribeDrafts, () => readDraft(key)),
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
  useThreadOutboxMessages: () => mocks.outbox,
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
vi.mock("./dispatcherRecoveryStore", () => ({
  updateDispatcherRecoveries: async (
    update: (records: readonly DispatcherRecovery[]) => readonly DispatcherRecovery[],
  ) => {
    mocks.recoveries = update(mocks.recoveries);
  },
}));
vi.mock("../../state/queries", () => ({ useTurnItemDetail: () => ({}) }));
vi.mock("../../features/threads/useOpenThreadLink", () => ({ useOpenThreadLink: () => vi.fn() }));
vi.mock("./NewDispatcherProjectPicker", () => ({
  NewDispatcherProjectPicker: ({
    onCreate,
  }: {
    onCreate: (
      project: { environmentId: typeof target.environmentId; id: ProjectId },
      settings: {
        modelSelection: typeof thread.modelSelection;
        runtimeMode: "approval-required";
      },
    ) => void;
  }) => (
    <button
      onClick={() =>
        onCreate(
          { environmentId: target.environmentId, id: ProjectId.make("project-1") },
          { modelSelection: thread.modelSelection, runtimeMode: "approval-required" },
        )
      }
    >
      Create dispatcher
    </button>
  ),
}));
vi.mock("./OrchestratorAnswerNotice", () => ({
  OrchestratorAnswerNotice: ({ answer }: { answer: AnswerNotice }) => (
    <button>Answer · {answer.title}</button>
  ),
}));
vi.mock("./useOrchestratorAnswers", () => ({
  useOrchestratorAnswers: () => ({ notices: mocks.answers }),
}));
vi.mock("./OrchestratorHiddenShelf", () => ({ OrchestratorHiddenShelf: () => null }));
vi.mock("./OrchestratorSwipeRow", () => ({ OrchestratorSwipeRow: () => null }));
vi.mock("./draftSubmission", () => ({ storeOrchestratorRequest: mocks.storeRequest }));
vi.mock("./pastedImages", () => ({ attachOrchestratorPastedImages: vi.fn() }));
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
  mocks.blocked = false;
  mocks.canOperate = true;
  mocks.savedTarget = target;
  mocks.recoveries = [];
  mocks.answers = [];
  mocks.outbox = {};
  mocks.origin = undefined;
  mocks.prepare.mockReset();
  mocks.dispatchPrepared.mockReset();
  mocks.respond.mockReset().mockResolvedValue({ _tag: "Success" });
  mocks.create.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  mocks.savePreferences
    .mockReset()
    .mockImplementation(
      async (update: {
        optimistic?: false;
        transform: () => { mobileOrchestratorTarget: ScopedThreadRef };
      }) => {
        expect(update.optimistic).toBe(false);
        const value = update.transform();
        mocks.savedTarget = value.mobileOrchestratorTarget;
        return AsyncResult.success(value);
      },
    );
  mocks.drag = undefined;
  mocks.swipeEnd = undefined;
  for (const key of Object.keys(drafts)) delete drafts[key];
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

function button(container: HTMLElement, name: string) {
  return Array.from(container.querySelectorAll("button")).find(
    (candidate) => candidate.getAttribute("aria-label") === name || candidate.textContent === name,
  );
}

function clarificationFixture(
  name: string,
  text: string,
  prompt: string,
  options: OrchestrationV2UserInputQuestion["options"] = [],
) {
  const now = DateTime.makeUnsafe("2026-12-02T09:00:00Z");
  const id = RunId.make(`${name}-run`);
  const messageId = MessageId.make(`${name}-message`);
  const nodeId = NodeId.make(`${name}-node`);
  const requestId = RuntimeRequestId.make(`${name}-request`);
  const runtimeRequest = {
    id: requestId,
    kind: "user_input",
    status: "pending",
    nodeId,
    providerTurnId: null,
    nativeRequestRef: null,
    responseCapability: { type: "message" },
    createdAt: now,
    resolvedAt: null,
  } satisfies OrchestrationV2RuntimeRequest;
  const item = {
    id: TurnItemId.make(`${name}-item`),
    type: "user_input_request",
    requestId,
    responseMode: "message",
    questions: [{ id: `${name}-question`, header: "Question", question: prompt, options }],
    threadId: target.threadId,
    runId: id,
    nodeId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: now,
    updatedAt: now,
  } satisfies OrchestrationV2TurnItem;
  return {
    run: { id, userMessageId: messageId },
    message: {
      id: messageId,
      threadId: target.threadId,
      role: "user" as const,
      creationSource: "mobile" as const,
      text: orchestratorRequest(text, `${name}-routing`),
    },
    runtimeRequest,
    item,
  };
}

describe("Orchestrator clarification replies", () => {
  const firstText = "Route the build request.\n\nUse the Mac dispatcher.";
  const firstPrompt = "Which **build** should I route?";
  const first = clarificationFixture("first", firstText, firstPrompt);
  const second = clarificationFixture("second", "Route the lint request.", "Which branch?");

  function showRequests(...fixtures: ReturnType<typeof clarificationFixture>[]) {
    mocks.origin = {
      runs: fixtures.map(({ run }) => run),
      messages: fixtures.map(({ message }) => message),
      runtimeRequests: fixtures.map(({ runtimeRequest }) => runtimeRequest),
      turnItems: fixtures.map(({ item }) => item),
    };
  }

  function sheet(container: HTMLElement): HTMLElement | null {
    return container.querySelector('[data-presentation="pageSheet"]');
  }

  function reply(container: HTMLElement): HTMLTextAreaElement {
    return sheet(container)!.querySelector('[aria-label="Your reply"]')!;
  }

  function typeReply(container: HTMLElement, value: string) {
    act(() => {
      const input = reply(container);
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  it("opens the card on the first tap and returns to the independent composer with the reply saved", () => {
    showRequests(first);
    mocks.keyboardShowing = true;
    drafts[draftKey] = { text: "Unsent Orchestrator draft", attachments: [] };
    using screen = mountScreen();
    act(() => button(screen.container, `Delivered · Needs clarification${firstText}`)!.click());
    expect(sheet(screen.container)?.textContent).toContain(firstText);
    expect(sheet(screen.container)?.textContent).toContain(firstPrompt);
    expect(sheet(screen.container)?.textContent).not.toContain("Jones mobile routing request v1");
    expect(reply(screen.container).value).toBe("");
    expect(button(sheet(screen.container)!, "Send")?.disabled).toBe(true);
    typeReply(screen.container, "The preview build.\nUse the latest commit.");
    act(() => button(sheet(screen.container)!, "Close")!.click());
    expect(sheet(screen.container)).toBeNull();
    expect(screen.editor().value).toBe("Unsent Orchestrator draft");
    act(() => button(screen.container, "View clarification")!.click());
    expect(reply(screen.container).value).toBe("The preview build.\nUse the latest commit.");
  });

  it("keeps separate replies for two cards and sends just once with the selected identities", async () => {
    showRequests(first, second);
    using screen = mountScreen();
    act(() => button(screen.container, `Delivered · Needs clarification${firstText}`)!.click());
    typeReply(screen.container, "Preview build");
    act(() => button(sheet(screen.container)!, "Close")!.click());
    act(() =>
      button(screen.container, "Delivered · Needs clarificationRoute the lint request.")!.click(),
    );
    expect(sheet(screen.container)?.textContent).toContain("Which branch?");
    expect(sheet(screen.container)?.textContent).not.toContain(firstText);
    expect(reply(screen.container).value).toBe("");
    typeReply(screen.container, "Use main.");
    const response = Promise.withResolvers<{ _tag: "Success" }>();
    mocks.respond.mockReturnValueOnce(response.promise);
    const send = button(sheet(screen.container)!, "Send")!;
    act(() => {
      send.click();
      send.click();
    });
    expect(mocks.respond).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: {
        threadId: target.threadId,
        requestId: "second-request",
        answers: {
          "second-question": expect.stringMatching(
            /^Continuation of mobile routing request second-routing \(original message second-message, clarification second-request\)\.[\s\S]*\n\nUse main\.$/u,
          ),
        },
      },
    });
    expect(mocks.storeRequest).not.toHaveBeenCalled();
    act(() => button(sheet(screen.container)!, "Close")!.click());
    expect(sheet(screen.container)).toBeNull();
    act(() => button(screen.container, `Delivered · Needs clarification${firstText}`)!.click());
    await act(async () => response.resolve({ _tag: "Success" }));
    expect(
      button(screen.container, "Delivered · Needs clarificationRoute the lint request."),
    ).toBeUndefined();
    expect(reply(screen.container).value).toBe("Preview build");
    expect(readDraft(clarificationDraftKey(target, second.runtimeRequest.id)).text).toBe("");
  });

  it("preserves the reply and inline failure through closing, then retries the same request", async () => {
    showRequests(first);
    mocks.respond.mockResolvedValueOnce({ _tag: "Failure" });
    using screen = mountScreen();
    act(() => button(screen.container, "View clarification")!.click());
    typeReply(screen.container, "The preview build.");
    await act(async () => button(sheet(screen.container)!, "Send")!.click());
    expect(sheet(screen.container)?.textContent).toContain("Could not submit the clarification.");
    expect(reply(screen.container).value).toBe("The preview build.");
    act(() => button(sheet(screen.container)!, "Close")!.click());
    act(() => button(screen.container, "View clarification")!.click());
    expect(sheet(screen.container)?.textContent).toContain("Could not submit the clarification.");
    expect(reply(screen.container).value).toBe("The preview build.");
    await act(async () => button(sheet(screen.container)!, "Send")!.click());
    expect(mocks.respond).toHaveBeenCalledTimes(2);
    expect(mocks.respond.mock.calls[0]).toEqual(mocks.respond.mock.calls[1]);
    expect(sheet(screen.container)).toBeNull();
  });

  it("keeps both entry points available for a choice request and offers dispatcher navigation", () => {
    showRequests(
      clarificationFixture("choices", "Route this.", "Where?", [
        { label: "Workspace", description: "Use the current workspace" },
      ]),
    );
    drafts[recoveryKey] = { text: "Unconfirmed draft", attachments: [] };
    using screen = mountScreen();
    act(() => button(screen.container, "Delivered · Needs clarificationRoute this.")!.click());
    expect(sheet(screen.container)?.textContent).toContain("Where?");
    expect(sheet(screen.container)?.textContent).toContain("Use the current workspace");
    expect(sheet(screen.container)?.textContent).toContain(
      "handled in the dispatcher conversation",
    );
    expect(sheet(screen.container)?.querySelector("textarea")).toBeNull();
    act(() => button(sheet(screen.container)!, "Close")!.click());
    act(() => button(screen.container, "View clarification")!.click());
    act(() => button(sheet(screen.container)!, "Open dispatcher")!.click());
    expect(sheet(screen.container)).toBeNull();
    expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith({
      name: "ThreadInspectorFullscreen",
      params: target,
    });
    expect(button(screen.container, "Open dispatcher")).toBeDefined();
    act(() => button(screen.container, "Dismiss notice")!.click());
    expect(button(screen.container, "View clarification")).toBeUndefined();
    expect(mocks.respond).not.toHaveBeenCalled();
  });

  it("holds the reply when the latest request no longer matches the selected message", () => {
    showRequests(first);
    using screen = mountScreen();
    act(() => button(screen.container, "View clarification")!.click());
    typeReply(screen.container, "The preview build.");
    showRequests({
      ...first,
      run: { ...first.run, userMessageId: second.message.id },
      message: second.message,
    });
    act(() => button(sheet(screen.container)!, "Send")!.click());
    expect(mocks.respond).not.toHaveBeenCalled();
    expect(reply(screen.container).value).toBe("The preview build.");
    expect(sheet(screen.container)?.textContent).toContain(
      "This question is no longer available here.",
    );
  });
});

describe("Dispatcher failure and selection", () => {
  const originalFailure = {
    ...target,
    messageId: MessageId.make("failed-mobile-request"),
    routingRequestId: "original-request",
    text: "Route this original request",
    attachmentNames: ["image.png"],
    failure: { message: "The provider could not start" },
  } satisfies DispatcherRecovery;

  it("keeps both recovery actions available for a dispatcher that cannot send", async () => {
    mocks.blocked = true;
    mocks.recoveries = [originalFailure];
    using screen = mountScreen();
    expect(screen.container.textContent).toContain("Dispatcher execution failed");
    expect(screen.container.textContent).toContain(originalFailure.text);
    expect(screen.container.textContent).not.toContain("Delivery unknown");
    expect(screen.container.textContent).not.toContain("Send failed");
    expect(button(screen.container, "Retry")).toBeUndefined();
    expect(button(screen.container, "Change provider/model")?.disabled).toBe(false);
    act(() => button(screen.container, "Change provider/model")!.click());
    expect(mocks.dispatch).toHaveBeenCalledWith({
      name: "ThreadSettingsSheet",
      params: { ...target, draftKey: expect.any(String), orchestrator: true },
    });
    act(() => button(screen.container, "Change dispatcher")!.click());
    expect(button(screen.container, "New Dispatcher")).toBeDefined();
    act(() => button(screen.container, "Close")!.click());
    await act(async () => button(screen.container, "Dismiss notice")!.click());
    screen.render();
    expect(screen.container.textContent).not.toContain("Dispatcher execution failed");
    expect(mocks.recoveries).toMatchObject([{ dismissed: true, text: "", attachmentNames: [] }]);
  });

  it.each([false, true])(
    "retries only a proven pre-start failure with no routing call (held: %s)",
    async (held) => {
      const runId = RunId.make("failed-run");
      const rootNodeId = NodeId.make("failed-root");
      const now = DateTime.makeUnsafe("2026-12-02T09:00:00Z");
      const recovered = { ...originalFailure, runId, attachmentNames: [] };
      mocks.recoveries = [recovered];
      const item = {
        id: TurnItemId.make("error"),
        threadId: target.threadId,
        runId,
        nodeId: rootNodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        title: null,
        startedAt: null,
        completedAt: now,
        updatedAt: now,
      };
      mocks.origin = {
        runs: [
          {
            id: runId,
            threadId: target.threadId,
            userMessageId: recovered.messageId,
            ordinal: 1,
            rootNodeId,
            status: "failed",
            providerInstanceId: thread.providerInstanceId,
            modelSelection: thread.modelSelection,
            providerThreadId: null,
            activeAttemptId: null,
            requestedAt: now,
            startedAt: null,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          } satisfies OrchestrationV2Run,
        ],
        turnItems: [
          {
            ...item,
            type: "error",
            status: "failed",
            failure: {
              code: "queued_start_failed",
              class: "unknown",
              message: recovered.failure.message,
              retryable: false,
            },
          },
          ...(held
            ? [
                {
                  ...item,
                  id: TurnItemId.make("held-operation"),
                  ordinal: 2,
                  type: "dynamic_tool" as const,
                  status: "completed" as const,
                  toolName: "t3-code.t3_thread_send",
                  input: { clientRequestId: "original-request:send" },
                  output: { code: "remote_admission_pending" },
                },
              ]
            : []),
        ],
      };
      const prepared = { fixture: "prepared-turn" };
      mocks.prepare.mockResolvedValueOnce(AsyncResult.success(prepared));
      mocks.dispatchPrepared.mockResolvedValueOnce(AsyncResult.success(undefined));
      using screen = mountScreen();
      if (held) {
        expect(button(screen.container, "Retry")).toBeUndefined();
        expect(screen.container.textContent).toContain("Routing is held for review.");
        return;
      }
      await act(async () => button(screen.container, "Retry")!.click());
      expect(mocks.prepare).toHaveBeenCalledExactlyOnceWith({
        environmentId: target.environmentId,
        input: expect.objectContaining({
          threadId: target.threadId,
          creationSource: "mobile",
          message: expect.objectContaining({
            text: orchestratorRequest(recovered.text, recovered.routingRequestId),
          }),
        }),
      });
      expect(mocks.dispatchPrepared).toHaveBeenCalledExactlyOnceWith({
        environmentId: target.environmentId,
        input: prepared,
      });
      expect(mocks.recoveries).toMatchObject([
        { ...target, messageId: recovered.messageId, dismissed: true, text: "" },
        { ...target, messageId: "fixture-id", text: recovered.text },
      ]);
      expect(mocks.recoveries[1]?.failure).toBeUndefined();
    },
  );

  it("keeps the existing dispatcher and retries selection of the confirmed new thread", async () => {
    mocks.recoveries = [originalFailure];
    mocks.savePreferences.mockResolvedValueOnce({ _tag: "Failure" });
    using screen = mountScreen();
    act(() => button(screen.container, "Change dispatcher")!.click());
    act(() => button(screen.container, "New Dispatcher")!.click());
    await act(async () => button(screen.container, "Create dispatcher")!.click());
    expect(mocks.savedTarget).toEqual(target);
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: expect.objectContaining({
        threadId: newTarget.threadId,
        projectId: "project-1",
        creationSource: "mobile",
        branch: null,
        worktreePath: null,
      }),
    });
    expect(mocks.storeRequest).not.toHaveBeenCalled();
    await act(async () => button(screen.container, "Retry dispatcher selection")!.click());
    screen.render();
    expect(mocks.savedTarget).toEqual(newTarget);
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(mocks.assignDraft).not.toHaveBeenCalled();
    expect(screen.container.textContent).toContain("Fresh dispatcher");
    expect(screen.container.textContent).toContain(originalFailure.text);
  });

  it("moves the unassigned draft after creating and confirming the first dispatcher", async () => {
    mocks.savedTarget = undefined;
    mocks.recoveries = [originalFailure];
    using screen = mountScreen();
    act(() => button(screen.container, "Change dispatcher")!.click());
    act(() => button(screen.container, "New Dispatcher")!.click());
    expect(mocks.assignDraft).not.toHaveBeenCalled();
    await act(async () => button(screen.container, "Create dispatcher")!.click());
    expect(mocks.savedTarget).toEqual(newTarget);
    expect(mocks.assignDraft).toHaveBeenCalledExactlyOnceWith(
      UNASSIGNED_ORCHESTRATOR_DRAFT,
      orchestratorDraftKey(newTarget),
    );
  });

  it("renders answers, failed execution, rejected sends and unknown delivery as separate notices", () => {
    mocks.answers = [
      {
        ...target,
        kind: "answer",
        direct: true,
        requestId: "answered-request",
        title: "A completed answer",
        preview: "A completed answer",
        markdown: "A completed answer",
        answeredAt: 0,
      },
    ];
    mocks.recoveries = [originalFailure];
    drafts[draftKey] = {
      text: "An unsent draft",
      attachments: [],
      orchestratorFailure: {
        text: "An unsent draft",
        messageId: MessageId.make("rejected"),
        reason: "Delivery was rejected",
      },
    };
    mocks.outbox = {
      [`${target.environmentId}:${target.threadId}`]: [
        {
          ...target,
          messageId: MessageId.make("awaiting-confirmation"),
          commandId: CommandId.make("awaiting-confirmation"),
          createdAt: "2026-12-02T09:00:00Z",
          fromOrchestrator: true,
          text: orchestratorRequest("Unsure if delivered", "awaiting-confirmation"),
          attachments: [],
        },
      ],
    };
    using screen = mountScreen();
    expect(button(screen.container, "Answer · A completed answer")).toBeDefined();
    expect(screen.container.textContent).toContain("Dispatcher execution failed");
    expect(screen.container.textContent).toContain("Send failed · Draft recovered");
    expect(screen.container.textContent).toContain("Delivery unknown");
    expect(screen.container.textContent).toContain("Unsure if delivered");
  });

  it("preserves selection on unconfirmed creation and retries the same identity", async () => {
    mocks.recoveries = [originalFailure];
    mocks.create.mockResolvedValueOnce({ _tag: "Failure" });
    using screen = mountScreen();
    act(() => button(screen.container, "Change dispatcher")!.click());
    act(() => button(screen.container, "New Dispatcher")!.click());
    await act(async () => button(screen.container, "Create dispatcher")!.click());
    expect(mocks.savedTarget).toEqual(target);
    expect(mocks.savePreferences).not.toHaveBeenCalled();
    await act(async () => button(screen.container, "Retry dispatcher creation")!.click());
    expect(mocks.create.mock.calls[1]).toEqual(mocks.create.mock.calls[0]);
    expect(mocks.savedTarget).toEqual(newTarget);
  });
});
