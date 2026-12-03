import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  CommonActions,
  StackActions,
  StackRouter,
  type NavigationState,
} from "@react-navigation/native";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  RunId,
  TurnItemId,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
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
  type ComponentProps,
  useContext,
  useImperativeHandle,
  useState,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { DraftComposerAttachment } from "../../lib/composerImages";
import type { ComposerEditorProps } from "../../native/T3ComposerEditor.types";
import {
  isPresentedRoute,
  nativeStackPopAction,
  projectWorkspaceStack,
} from "../../native/workspace-stack-projection";
import {
  selectWorkspaceDetail,
  workspaceDetailRouter,
} from "../../features/layout/workspace/workspace-detail-selection";
import { workspaceSelectionsIn } from "../../features/layout/workspace/workspace-tab-navigation";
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
import { ORCHESTRATOR_DIRECT_THREAD_ROUTE } from "./directThreadNavigation";
import {
  OrchestratorDirectThreadScreen,
  orchestratorDirectThreadOptions,
} from "./OrchestratorDirectThreadScreen";

type SwipeEnd = (event: { translationX: number; translationY: number }, success: boolean) => void;

const mocks = vi.hoisted(() => ({
  dismiss: vi.fn(),
  blur: vi.fn(),
  focus: vi.fn(),
  dispatch: vi.fn(),
  goBack: vi.fn(),
  answerInput: vi.fn(),
  pendingInput: null as ScopedThreadRef | null,
  linkedReader: false,
  flushPendingInput: vi.fn(async () => {}),
  storeRequest: vi.fn(async () => {}),
  create: vi.fn(),
  prepare: vi.fn(),
  dispatchPrepared: vi.fn(),
  origin: undefined as
    | {
        runs: readonly OrchestrationV2Run[];
        turnItems: readonly OrchestrationV2TurnItem[];
        messages?: readonly Pick<
          import("@t3tools/contracts").OrchestrationV2ThreadProjection["messages"][number],
          "id" | "role" | "creationSource" | "text" | "runId" | "threadId"
        >[];
      }
    | undefined,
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
const navigationState = createContext<NavigationState | undefined>(undefined);

const target = { environmentId: EnvironmentId.make("vps"), threadId: ThreadId.make("dispatcher") };
const routedTarget = {
  environmentId: EnvironmentId.make("laptop"),
  threadId: ThreadId.make("routed"),
};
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
function readDraft(key: string | null) {
  return (key && drafts[key]) || emptyDraft;
}

function Host({ children }: { children?: ReactNode }) {
  return <div>{children}</div>;
}

function Pressable({
  children,
  accessibilityLabel,
  accessibilityHint,
  accessibilityState,
  disabled,
  onPress,
}: {
  children?: ReactNode;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  accessibilityState?: { expanded?: boolean };
  disabled?: boolean;
  onPress?: () => void;
}) {
  const label = accessibilityLabel ?? accessibilityHint;
  if (!label) {
    return (
      <div data-outside="" onClick={onPress}>
        {children}
      </div>
    );
  }
  return (
    <button
      aria-label={label}
      aria-expanded={accessibilityState?.expanded}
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
  Modal: ({ children, visible = true }: { children: ReactNode; visible?: boolean }) =>
    visible ? <section role="dialog">{children}</section> : null,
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
  useKeyboardState: () => (useContext(screenState).keyboardShowing ? 320 : 0),
  useReanimatedKeyboardAnimation: () => ({ height: { value: 0 } }),
}));
vi.mock("../../features/keyboard/useSoftKeyboardShowing", () => ({
  useSoftKeyboardShowing: () => useContext(screenState).keyboardShowing,
}));
vi.mock("@react-navigation/native", async () => {
  const { createRequire } = await import("node:module");
  const requireFromNative = createRequire(
    createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
  );
  const requireFromCore = createRequire(
    requireFromNative.resolve("@react-navigation/core/package.json"),
  );
  return {
    ...requireFromCore("@react-navigation/routers"),
    useIsFocused: () => useContext(screenState).screenFocused,
    useNavigation: () => ({ dispatch: mocks.dispatch, goBack: mocks.goBack }),
    useNavigationState: (select: (state: NavigationState) => unknown) => {
      const state = useContext(navigationState);
      return state ? select(state) : undefined;
    },
  };
});
vi.mock("expo-glass-effect", () => ({ isGlassEffectAPIAvailable: () => false }));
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
vi.mock("../../components/ui/useControlTheme", () => ({ useControlTheme: () => ({ colors: {} }) }));
vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({
    children,
    alwaysBounceVertical,
    contentContainerStyle,
    keyboardDismissMode,
    keyboardShouldPersistTaps,
    onScrollBeginDrag,
    contentOffset,
    onScroll,
  }: {
    children: ReactNode;
    alwaysBounceVertical?: boolean;
    contentContainerStyle?: { flexGrow?: number };
    keyboardDismissMode?: string;
    keyboardShouldPersistTaps?: string;
    onScrollBeginDrag?: () => void;
    contentOffset?: { y: number };
    onScroll?: (event: { nativeEvent: { contentOffset: { x: number; y: number } } }) => void;
  }) => {
    mocks.drag = onScrollBeginDrag;
    return (
      <div
        data-scroll=""
        data-bounces={alwaysBounceVertical}
        data-fill={contentContainerStyle?.flexGrow}
        data-dismiss-mode={keyboardDismissMode}
        data-taps={keyboardShouldPersistTaps}
        data-content-offset={contentOffset?.y}
        onScroll={(event) =>
          onScroll?.({ nativeEvent: { contentOffset: { x: 0, y: event.currentTarget.scrollTop } } })
        }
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
  ThreadSwipeable: ({ children }: { children: (close: () => void) => ReactNode }) =>
    children(() => {}),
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
vi.mock("../../features/threads/ThreadRouteScreen", () => ({
  ThreadRouteScreen: ({
    route,
    inspectorPresentation,
  }: {
    route: { params: ScopedThreadRef };
    inspectorPresentation: { onClose: () => void };
  }) => (
    <section data-thread={route.params.threadId}>
      <button onClick={inspectorPresentation.onClose}>Close thread</button>
      {mocks.pendingInput?.threadId === route.params.threadId ? (
        <button onClick={mocks.answerInput}>Answer input</button>
      ) : null}
    </section>
  ),
}));
vi.mock("../../features/threads/thread-inspector-preview", () => ({ InspectorContentScope: Host }));
vi.mock("../../features/threads/LinkedThreadSheet", () => ({
  LinkedThreadSheet: ({
    route,
  }: ComponentProps<
    typeof import("../../features/threads/LinkedThreadSheet").LinkedThreadSheet
  >) => <section data-thread={route.params.threadId} data-via={route.params.viaEnvironmentId} />,
}));
vi.mock("../../features/files/FileMarkdownPreview", () => ({
  useMarkdownPreviewStyles: () => ({ nativeTextStyle: {} }),
}));
vi.mock("../../native/SelectableMarkdownText", () => ({
  SelectableMarkdownText: ({ onLinkPress }: { onLinkPress: (href: string) => void }) => (
    <button onClick={() => onLinkPress("t3-thread://v2/laptop/routed")}>Research</button>
  ),
}));
vi.mock("../../lib/openExternalUrl", () => ({ tryOpenWebLink: vi.fn() }));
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
          visibleTurnItems: [],
          ...mocks.origin,
          runtimeRequests:
            mocks.pendingInput?.threadId === target.threadId
              ? [{ status: "pending", kind: "user_input", nodeId: "root" }]
              : [],
          nodes: mocks.origin.runs.map((run) => ({ id: "root", runId: run.id })),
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
  resolveThreadLink: () => routedTarget,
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
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ presentationById: new Map() }),
}));
vi.mock("../../state/peerLinks", () => ({
  useLinkedEnvironments: () =>
    mocks.linkedReader ? new Map([[routedTarget.environmentId, "Laptop"]]) : new Map(),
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
  threadEnvironment: {
    create: mocks.create,
    prepareTurn: mocks.prepare,
    dispatchPreparedTurn: mocks.dispatchPrepared,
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
vi.mock("./dispatcherRecoveryStore", () => ({
  updateDispatcherRecoveries: async (
    update: (records: readonly DispatcherRecovery[]) => readonly DispatcherRecovery[],
  ) => {
    mocks.recoveries = update(mocks.recoveries);
  },
}));
vi.mock("../../state/queries", () => ({ useTurnItemDetail: () => ({}) }));
vi.mock("../../features/threads/useOpenLinkedThread", () => ({
  useOpenLinkedThread: () => vi.fn(),
  useOpenLinkedThreadRead: () => vi.fn(),
}));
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
vi.mock("./useOrchestratorAnswers", () => ({
  useOrchestratorAnswers: () => ({ notices: mocks.answers }),
}));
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
    queues: {
      done: { visible: [], hidden: [] },
      input: { visible: mocks.pendingInput ? [mocks.pendingInput] : [], hidden: [] },
    },
  }),
}));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  mocks.keyboardShowing = false;
  mocks.screenFocused = true;
  mocks.pendingInput = null;
  mocks.linkedReader = false;
  mocks.blocked = false;
  mocks.savedTarget = target;
  mocks.recoveries = [];
  mocks.answers = [];
  mocks.outbox = {};
  mocks.origin = undefined;
  mocks.dispatch.mockReset();
  mocks.goBack.mockReset();
  mocks.answerInput.mockReset();
  mocks.prepare.mockReset();
  mocks.dispatchPrepared.mockReset();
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
  delete drafts[draftKey];
  delete drafts[recoveryKey];
});
afterEach(() => vi.unstubAllGlobals());

function mountScreen() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (active = true, state?: NavigationState) => {
    const top = state?.routes[state.index];
    root.render(
      <navigationState.Provider value={state}>
        <NativeWorkspaceTabActivityContext value={{ active, isActive: () => active }}>
          <screenState.Provider
            value={{
              keyboardShowing: mocks.keyboardShowing,
              screenFocused: top ? top.name === "Home" : mocks.screenFocused,
            }}
          >
            <MobileOrchestratorScreen />
          </screenState.Provider>
        </NativeWorkspaceTabActivityContext>
        {top?.name === ORCHESTRATOR_DIRECT_THREAD_ROUTE ? (
          <OrchestratorDirectThreadScreen
            route={top as ComponentProps<typeof OrchestratorDirectThreadScreen>["route"]}
          />
        ) : null}
      </navigationState.Provider>,
    );
  };
  act(() => render());
  return {
    render: (active = true) => act(() => render(active)),
    renderNavigation: render,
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
      expect.objectContaining({
        payload: expect.objectContaining({ name: "ThreadSettingsSheet" }),
      }),
    );
  });
});

function button(container: HTMLElement, name: string) {
  return Array.from(container.querySelectorAll("button")).find(
    (candidate) => candidate.getAttribute("aria-label") === name || candidate.textContent === name,
  );
}

function dispatcherReceiptFixture(pendingInput: ScopedThreadRef) {
  const runId = RunId.make("routing-run");
  const messageId = MessageId.make("routing-message");
  const now = DateTime.makeUnsafe("2026-11-30T00:00:00Z");
  mocks.pendingInput = pendingInput;
  mocks.origin = {
    messages: [
      {
        id: messageId,
        role: "user",
        creationSource: "mobile",
        text: orchestratorRequest("Route a request", "routing-request"),
        runId,
        threadId: target.threadId,
      },
    ],
    runs: [
      {
        id: runId,
        threadId: target.threadId,
        userMessageId: messageId,
        ordinal: 1,
        rootNodeId: NodeId.make("root"),
        status: "running",
        providerInstanceId: thread.providerInstanceId,
        modelSelection: thread.modelSelection,
        providerThreadId: null,
        activeAttemptId: null,
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    ],
    turnItems: [
      {
        id: TurnItemId.make("dispatch"),
        type: "dynamic_tool",
        threadId: target.threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        title: null,
        startedAt: null,
        completedAt: null,
        updatedAt: now,
        status: "completed",
        toolName: "t3-code.t3_thread_send",
        input: { ...routedTarget, clientRequestId: "routing-request:send" },
        output: {
          threadId: routedTarget.threadId,
          runId: "routed-run",
          delivery: "started",
          link: "t3-thread://v2/laptop/routed",
        },
      },
    ],
  };
}

function mountNavigationScreen() {
  const screen = mountScreen();
  const base = StackRouter({});
  const router = { ...base, ...workspaceDetailRouter(base) };
  const options = {
    routeNames: ["Home", ORCHESTRATOR_DIRECT_THREAD_ROUTE, "Thread"],
    routeParamList: {},
    routeGetIdList: {},
  };
  let state = router.getInitialState(options);
  const home = state.routes[0]!;
  let orchestratorActive = true;
  type RouterAction = Parameters<typeof router.getStateForAction>[1];
  const dispatch = (action: RouterAction) => {
    const next = router.getStateForAction(state, action, options);
    if (!next) throw new Error(`Rejected ${action.type}`);
    state = router.getRehydratedState(next, options);
    screen.renderNavigation(orchestratorActive, state);
  };
  mocks.dispatch.mockImplementation(dispatch);
  mocks.goBack.mockImplementation(() => dispatch(CommonActions.goBack()));
  mocks.answerInput.mockImplementation(() => {
    mocks.pendingInput = null;
    screen.renderNavigation(orchestratorActive, state);
  });
  act(() => screen.renderNavigation(true, state));
  return {
    ...screen,
    home,
    state: () => state,
    click: (label: string) => act(() => button(screen.container, label)!.click()),
    nativeBack() {
      const action = nativeStackPopAction(state, state.routes[state.index]!.key, home.key);
      if (!action) throw new Error("No native pop");
      act(() => dispatch(action));
    },
    openFromThreads(params: ScopedThreadRef) {
      orchestratorActive = false;
      act(() =>
        dispatch(selectWorkspaceDetail({ name: "Thread", params }) as unknown as RouterAction),
      );
    },
  };
}

describe("direct Orchestrator thread navigation", () => {
  it.each([
    { label: "Open dispatcher", destination: target, answer: false },
    { label: "Open dispatcher", destination: target, answer: true },
    { label: "Open routed thread", destination: routedTarget, answer: false },
    { label: "Open routed thread", destination: routedTarget, answer: true },
  ])(
    "returns from $label to the same Composer with answer submitted $answer",
    ({ label, destination, answer }) => {
      dispatcherReceiptFixture(destination);
      using screen = mountNavigationScreen();
      const scroll = screen.container.querySelector<HTMLElement>("[data-scroll]")!;
      scroll.scrollTop = 87;
      const receipt = "Sent message: Route a request";
      screen.click(receipt);
      expect(button(screen.container, receipt)?.getAttribute("aria-expanded")).toBe("true");
      expect(button(screen.container, "Input 1")).toBeDefined();

      screen.click(label);
      const state = screen.state();
      const stack = projectWorkspaceStack(
        state,
        (route) =>
          route.name === ORCHESTRATOR_DIRECT_THREAD_ROUTE &&
          isPresentedRoute(orchestratorDirectThreadOptions),
      );
      expect(stack.primary).toEqual(screen.home);
      expect(stack.detail).toMatchObject([
        { name: ORCHESTRATOR_DIRECT_THREAD_ROUTE, params: destination },
      ]);
      expect(stack.overlays).toEqual([]);
      expect(orchestratorDirectThreadOptions.gestureEnabled).toBe(true);
      expect(screen.container.querySelector("[data-thread]")?.getAttribute("data-thread")).toBe(
        destination.threadId,
      );
      expect(workspaceSelectionsIn(state.routes, {})).toEqual({});

      if (answer) screen.click("Answer input");
      screen.nativeBack();
      expect(screen.state().routes).toEqual([screen.home]);
      expect(screen.container.querySelector("[data-thread]")).toBeNull();
      expect(screen.container.querySelector("[data-scroll]")).toBe(scroll);
      expect(scroll.scrollTop).toBe(87);
      expect(button(screen.container, receipt)?.getAttribute("aria-expanded")).toBe("true");
      expect(button(screen.container, answer ? "Input 0" : "Input 1")).toBeDefined();
      if (destination === target) {
        expect(scroll.textContent).toContain(
          answer ? "Dispatcher is working" : "Dispatcher needs your input",
        );
      }
    },
  );

  it("pops the scoped card on X and keeps a later Threads selection in normal history", () => {
    using screen = mountNavigationScreen();
    screen.click("Open dispatcher");
    screen.click("Close thread");
    expect(mocks.goBack).toHaveBeenCalledOnce();
    expect(screen.state().routes).toEqual([screen.home]);
    screen.openFromThreads(routedTarget);
    expect(screen.state().routes.map((route) => route.name)).toEqual(["Home", "Thread"]);
    expect(workspaceSelectionsIn(screen.state().routes, {}).threads).toMatchObject(routedTarget);
    screen.nativeBack();
    expect(screen.state().routes).toEqual([screen.home]);
    expect(button(screen.container, "Open dispatcher")).toBeUndefined();
  });

  it("restores the selected Answer sheet and its scroll after opening a linked read-only thread", () => {
    mocks.linkedReader = true;
    mocks.answers = [
      {
        ...target,
        kind: "answer",
        requestId: "answer-request",
        title: "A completed answer",
        preview: "A completed answer",
        markdown: "Completed answer",
        answeredAt: 0,
        direct: true,
      },
    ];
    using screen = mountNavigationScreen();
    screen.click("Open the full answer");
    const sheetScroll = screen.container.querySelector<HTMLElement>(
      '[role="dialog"] [data-scroll]',
    )!;
    sheetScroll.scrollTop = 63;
    act(() => sheetScroll.dispatchEvent(new Event("scroll")));
    screen.click("Research");
    expect(screen.container.querySelector('[role="dialog"]')).toBeNull();
    expect(screen.container.querySelector("[data-thread]")?.getAttribute("data-via")).toBe(
      target.environmentId,
    );
    expect(screen.state().routes[1]).toMatchObject({
      name: ORCHESTRATOR_DIRECT_THREAD_ROUTE,
      params: { ...routedTarget, viaEnvironmentId: target.environmentId, label: "Laptop" },
    });
    screen.nativeBack();
    expect(screen.container.querySelector('[role="dialog"]')?.textContent).toContain(
      "A completed answer",
    );
    expect(
      screen.container
        .querySelector('[role="dialog"] [data-scroll]')
        ?.getAttribute("data-content-offset"),
    ).toBe("63");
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
    expect(mocks.dispatch).toHaveBeenCalledWith(
      StackActions.push("ThreadSettingsSheet", {
        ...target,
        draftKey: expect.any(String),
        orchestrator: true,
      }),
    );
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
          },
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
