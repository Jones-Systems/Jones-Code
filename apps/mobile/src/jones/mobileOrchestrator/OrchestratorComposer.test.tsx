/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import type { MainRow, Mains } from "@t3tools/client-runtime/jones/mains";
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
  RuntimeRequestId,
  TurnItemId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { DispatcherSlotState } from "@t3tools/contracts/jones/dispatcher";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import { compactT3McpToolOutput } from "@t3tools/shared/toolOutput";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type * as Atom from "effect/reactivity/Atom";
import {
  act,
  createContext,
  type ComponentProps,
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
import type { Preferences } from "../../persistence/mobile-preferences";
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
  answerReplyDraftKey,
  classifyOrchestratorPreamble,
  orchestratorDraftKey,
  orchestratorRecoveryDraftKey,
  orchestratorRequest,
  readOrchestratorAnswerReply,
  readOrchestratorRequest,
  UNASSIGNED_ORCHESTRATOR_DRAFT,
} from "./draft";
import { revalidateDispatcherPreamble } from "./dispatcherPreamble";
import type { ComposerDraft } from "../../state/use-composer-drafts";
import type { QueuedThreadMessage } from "../../state/thread-outbox-model";
import { dismissAnswerNotice, type AnswerNotice, type AnswerRecord } from "./answerNotices";
import type { DispatcherRecovery } from "./dispatcherFailure";
import type { DispatcherNoticeDismissal } from "./dispatcherNoticePresentation";
import type { ThreadSwipeable } from "../../features/home/thread-swipe-actions";
import {
  MobileOrchestratorScreen,
  orchestratorDraftSummaryAtom,
  summarizeOrchestratorDrafts,
} from "./MobileOrchestratorScreen";
import { OrchestratorMainsSheet } from "./OrchestratorMainsSheet";
import { ORCHESTRATOR_DIRECT_THREAD_ROUTE } from "./directThreadNavigation";
import {
  OrchestratorDirectThreadScreen,
  orchestratorDirectThreadOptions,
} from "./OrchestratorDirectThreadScreen";
import type { ClarificationReply } from "./clarificationReply";
import { RegistryContext } from "@effect/atom-react";
import { clarificationDraftKey } from "./requestRecovery";
import { structuredSubmissionsAtom } from "./structuredClarification";

type SwipeEnd = (event: { translationX: number; translationY: number }, success: boolean) => void;
type TabSwipeEnd = { translationX: number; translationY: number; canceled: boolean };
type TestGesture = {
  handlerTag: number;
  config: {
    enabled: boolean;
    onTouchesDown?: (event: { handlerTag: number }) => void;
    onDeactivate?: (event: TabSwipeEnd) => void;
  };
};

const gestureDetectors = new WeakMap<Element, TestGesture>();
let nextHandlerTag = 1;
function useTestGesture(config: TestGesture["config"]): TestGesture {
  const [handlerTag] = useState(() => nextHandlerTag++);
  return { handlerTag, config };
}

// Expo folds Platform.OS at compile time. Android uses the inspector and normal thread routes.
const android = process.env.T3_MOBILE_TEST_PLATFORM === "android";
const dispatcherRoute = android ? "ThreadInspectorFullscreen" : ORCHESTRATOR_DIRECT_THREAD_ROUTE;
const linkedRoute = android ? "LinkedThread" : ORCHESTRATOR_DIRECT_THREAD_ROUTE;
const mocks = vi.hoisted(() => ({
  dismiss: vi.fn(),
  blur: vi.fn(),
  focus: vi.fn(),
  dispatch: vi.fn(),
  goBack: vi.fn(),
  navigate: vi.fn(),
  syncedOrder: undefined as readonly EnvironmentId[] | undefined,
  answerInput: vi.fn(),
  pendingInput: null as ScopedThreadRef | null,
  completedThread: null as typeof thread | null,
  hideThread: vi.fn(),
  failGesture: vi.fn<(tag: number) => void>(),
  linkedReader: false,
  flushPendingInput: vi.fn(async () => true),
  storeRequest: vi.fn<typeof import("./draftSubmission").storeOrchestratorRequest>(async () => {}),
  create: vi.fn(),
  prepare: vi.fn(),
  dispatchPrepared: vi.fn(),
  respond: vi.fn(),
  saveReply: vi.fn<(reply: ClarificationReply) => Promise<void>>(),
  replies: [] as readonly ClarificationReply[],
  missingShell: false,
  connected: true,
  canOperate: true,
  origin: undefined as DispatcherFixture | undefined,
  hasEarlierHistory: false,
  loadHistory: vi.fn(),
  modelSettings: {} as { modelSelection?: typeof thread.modelSelection },
  quickOptions: false,
  dispatching: {} as Record<string, boolean>,
  window: { height: 667, width: 375, fontScale: 1 },
  cadenceStorage: new Map<string, string>(),
  savePreferences: vi.fn(),
  bindSlot: vi.fn(),
  rotateSlot: vi.fn(),
  hostChoosesModel: false,
  dispatcherUnavailable: false,
  manualOverride: undefined as Preferences["manualThreadOverride"],
  failoverOrder: undefined as Preferences["dispatcherFailoverOrder"],
  assignDraft: vi.fn(),
  blocked: false,
  savedTarget: undefined as ScopedThreadRef | undefined,
  recoveries: [] as readonly DispatcherRecovery[],
  noticeDismissals: [] as readonly DispatcherNoticeDismissal[],
  statusSwipeEnabled: true,
  mains: null as Mains | null,
  dismissAnswer: vi.fn(),
  dispatcherSlot: undefined as DispatcherSlotState | undefined,
  answers: [] as readonly AnswerNotice[],
  dismissedAnswers: [] as readonly AnswerRecord[],
  outbox: {} as Record<string, readonly QueuedThreadMessage[]>,

  keyboardShowing: false,
  keyboardTranslation: 0,
  screenFocused: true,
  drag: undefined as (() => void) | undefined,
  swipeEnd: undefined as SwipeEnd | undefined,
  dismissModal: undefined as (() => void) | undefined,
  copyText: vi.fn<typeof import("../../lib/copyTextWithHaptic").tryCopyTextWithHaptic>(),
  composerDraftsAtom: undefined as Atom.Writable<Record<string, ComposerDraft>> | undefined,
  keyboardFrameHeight: null as number | null,
  keyboardFrameListeners: new Set<() => void>(),
  screenRenders: 0,
  footerRenders: 0,
}));
const screenState = createContext({
  keyboardShowing: false,
  keyboardTranslation: 0,
  screenFocused: true,
});
// Notify memoized preference readers when a delivery arrives without changing composer props.
const recoveryState = createContext<readonly DispatcherRecovery[]>([]);
const navigationState = createContext<NavigationState | undefined>(undefined);
const fallbackAction = vi.hoisted(() => ({
  confirm: vi.fn<(request: { onConfirm: () => void }) => void>(),
  enqueue: vi.fn(async (_message: QueuedThreadMessage) => {}),
}));
vi.mock("../../components/ui/Dialog", () => ({ confirm: fallbackAction.confirm }));

const target = { environmentId: EnvironmentId.make("vps"), threadId: ThreadId.make("dispatcher") };
const routedTarget = {
  environmentId: EnvironmentId.make("laptop"),
  threadId: ThreadId.make("routed"),
};
const thread = presentThreadShell(
  target.environmentId,
  makeRawThreadShell({ id: target.threadId, title: "Dispatcher" }),
);
const readySlot: DispatcherSlotState = {
  slot: "primary",
  revision: 1,
  binding: {
    threadId: target.threadId,
    projectId: thread.projectId,
    threadCreatedAt: thread.createdAt,
    updatedAt: thread.updatedAt,
  },
  status: "ready",
  previousThreadId: null,
  modelSummary: null,
};
const manualThread = presentThreadShell(
  routedTarget.environmentId,
  makeRawThreadShell({ id: routedTarget.threadId, title: "Laptop chat" }),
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
let drafts: Record<string, ComposerDraft> = {};
const draftListeners = new Set<() => void>();
function readDraft(key: string | null) {
  return (key && drafts[key]) || emptyDraft;
}

type DispatcherFixture = {
  runs: readonly (OrchestrationV2Run | Pick<OrchestrationV2Run, "id" | "userMessageId">)[];
  turnItems: readonly OrchestrationV2TurnItem[];
  runtimeRequests?: readonly OrchestrationV2RuntimeRequest[];
  messages?: readonly (Pick<
    OrchestrationV2ConversationMessage,
    "id" | "threadId" | "role" | "creationSource" | "text"
  > &
    Partial<Pick<OrchestrationV2ConversationMessage, "runId" | "createdBy" | "attachments">>)[];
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
  accessibilityHint,
  accessibilityState,
  accessibilityRole,
  disabled,
  onPress,
}: {
  children?: ReactNode;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  accessibilityState?: { expanded?: boolean; selected?: boolean };
  accessibilityRole?: string;
  disabled?: boolean;
  onPress?: () => void;
}) {
  const label = accessibilityLabel ?? accessibilityHint;
  if (!label && accessibilityRole !== "button") {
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
      aria-pressed={accessibilityState?.selected}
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
  Modal: ({
    children,
    visible = true,
    presentationStyle,
    onDismiss,
  }: {
    children: ReactNode;
    visible?: boolean;
    presentationStyle?: string;
    onDismiss?: () => void;
  }) => {
    if (onDismiss) mocks.dismissModal = onDismiss;
    return visible ? (
      <section role="dialog" data-presentation={presentationStyle}>
        {children}
      </section>
    ) : null;
  },
  TextInput: () => null,
  Platform: { OS: process.env.T3_MOBILE_TEST_PLATFORM ?? "ios" },
  Pressable,
  StyleSheet: { create: (styles: unknown) => styles },
  View: Host,
  useWindowDimensions: () => mocks.window,
}));
vi.mock("react-native-reanimated", () => ({
  default: {
    View: ({
      style,
      children,
      className,
      pointerEvents,
      testID,
    }: {
      style?: { height?: number };
      children?: ReactNode;
      className?: string;
      pointerEvents?: "none";
      testID?: string;
    }) => (
      <div
        className={className}
        data-testid={testID}
        style={{ height: style?.height, pointerEvents }}
      >
        {children}
      </div>
    ),
  },
  FadeIn: { duration: () => undefined },
  useAnimatedStyle: (style: () => unknown) => style(),
  withTiming: (height: number) => height,
  ReduceMotion: { System: "system" },
  useReducedMotion: () => true,
}));
vi.mock("react-native-gesture-handler", () => ({
  GestureDetector: ({ children, gesture }: { children: ReactNode; gesture: TestGesture }) => {
    if (!gesture.config) return <div data-chrome="">{children}</div>;
    return (
      <div
        data-tab-pan={gesture.config.onDeactivate ? "" : undefined}
        data-tab-guard={gesture.config.onTouchesDown ? "" : undefined}
        ref={(node) => {
          if (node) gestureDetectors.set(node, gesture);
        }}
      >
        {children}
      </div>
    );
  },
  GestureStateManager: { fail: mocks.failGesture },
  usePanGesture: useTestGesture,
  useManualGesture: useTestGesture,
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
  useKeyboardState: () => {
    const fallback = useContext(screenState).keyboardShowing ? 320 : 0;
    const frameHeight = useSyncExternalStore(
      (listener) => {
        mocks.keyboardFrameListeners.add(listener);
        return () => void mocks.keyboardFrameListeners.delete(listener);
      },
      () => mocks.keyboardFrameHeight,
    );
    return frameHeight ?? fallback;
  },
  useReanimatedKeyboardAnimation: () => ({
    height: { value: useContext(screenState).keyboardTranslation },
  }),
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
    useNavigation: () => ({
      dispatch: mocks.dispatch,
      goBack: mocks.goBack,
      navigate: mocks.navigate,
    }),
    useNavigationState: (select: (state: NavigationState) => unknown) => {
      const state = useContext(navigationState);
      return state ? select(state) : undefined;
    },
  };
});
vi.mock("expo-glass-effect", () => ({ isGlassEffectAPIAvailable: () => false }));
vi.mock("@effect/atom-react", async (importOriginal) => {
  const { useAtomValue: readAtom, RegistryContext } =
    await importOriginal<typeof import("@effect/atom-react")>();
  return {
    RegistryContext,
    useAtom: () => useState("compose"),
    useAtomValue: (
      source: (() => unknown) | Atom.Atom<unknown>,
      select?: (value: unknown) => unknown,
    ) => {
      const value = typeof source === "function" ? source() : readAtom(source);
      return select ? select(value) : value;
    },
  };
});
vi.mock("@legendapp/list/react-native", () => ({
  LegendList: ({
    data,
    renderItem,
  }: {
    data?: readonly (typeof thread)[];
    renderItem?: (props: { item: typeof thread; index: number }) => ReactNode;
  }) => (
    <>
      {data?.map((item, index) => (
        <div key={item.id}>{renderItem?.({ item, index })}</div>
      ))}
    </>
  ),
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaProvider: Host, SafeAreaView: Host }));
vi.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ appearance: { baseFontSize: 16 } }),
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ className, children }: { className?: string; children?: ReactNode }) => (
    <span className={className}>{children}</span>
  ),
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
  Notice: ({ message, tone }: { message: string; tone?: string }) => (
    <div role="status" data-tone={tone}>
      {message}
    </div>
  ),
}));
vi.mock("../../components/ui/Toast", () => ({
  Toast: ({ message }: { message: string }) => <div role="status">{message}</div>,
}));
vi.mock("../../components/ui/useControlTheme", () => ({
  useControlTheme: () => ({ colors: { "--color-screen": "#101010" } }),
}));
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
    if (onScrollBeginDrag) mocks.drag = onScrollBeginDrag;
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
    selected,
  }: {
    options: { value: string; label: string }[];
    onSelect: (value: string) => void;
    selected: string;
  }) =>
    options.map(({ value, label }) => (
      <button
        key={value}
        role="tab"
        aria-selected={value === selected}
        onClick={() => onSelect(value)}
        aria-label={label}
      />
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
  ThreadSwipeable: ({
    children,
    fullSwipeAction,
    primaryAction,
    secondaryAction,
  }: ComponentProps<typeof ThreadSwipeable>) => (
    <div data-secondary-action={secondaryAction === null ? "none" : "present"}>
      {children(() => {}, {
        accessibilityActions: [{ name: "swipePrimary", label: primaryAction.accessibilityLabel }],
        onAccessibilityAction: ({ nativeEvent }) => {
          if (nativeEvent.actionName === "swipePrimary") primaryAction.onPress();
        },
      })}
      <button aria-label={`Simulate partial left swipe: ${primaryAction.accessibilityLabel}`} />
      <button aria-label={`Simulate cancelled left swipe: ${primaryAction.accessibilityLabel}`} />
      <button
        aria-label={`Simulate full left swipe: ${primaryAction.accessibilityLabel}`}
        onClick={() => {
          if (
            mocks.statusSwipeEnabled &&
            fullSwipeAction === "primary" &&
            secondaryAction === null
          ) {
            primaryAction.onPress();
          }
        }}
      />
    </div>
  ),
  SwipeableScrollGateProvider: Host,
  useSwipeableScrollGate: (options?: { onScrollBeginDrag?: () => void }) => ({
    swipeEnabled: mocks.statusSwipeEnabled,
    scrollGateHandlers: {
      onScrollBeginDrag: options?.onScrollBeginDrag,
      onScroll: () => {
        mocks.statusSwipeEnabled = false;
      },
    },
  }),
}));
vi.mock("../../features/layout/workspace/WorkspaceTabsContext", () => ({
  // Native retained tabs intentionally report their own pinned tab as the selected tab.
  useWorkspaceTabs: () => {
    mocks.footerRenders += 1;
    return { state: { selectedTab: "orchestrator" }, bottomClearance: 110 };
  },
}));
vi.mock("../../features/voice-input/ComposerDictationControl", () => ({
  ComposerDictationError: () => null,
  ComposerDictationButton: () => <button aria-label="Dictate" />,
  ComposerDictationLevelPill: () => null,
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
  SelectableMarkdownText: ({
    markdown,
    onLinkPress,
  }: {
    markdown: string;
    onLinkPress?: (href: string) => void;
  }) =>
    onLinkPress ? (
      <>
        <pre>{markdown}</pre>
        <button onClick={() => onLinkPress("t3-thread://v2/laptop/routed")}>Research</button>
      </>
    ) : (
      <div>{markdown}</div>
    ),
}));
vi.mock("../../lib/copyTextWithHaptic", () => ({ tryCopyTextWithHaptic: mocks.copyText }));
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
        onInput={(event) => {
          props.onChangeText(event.currentTarget.value);
          props.onContentSizeChange?.({
            height: event.currentTarget.value.split("\n").length * 24,
            width: 100,
          });
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || props.enterBehavior === "send"))
            props.onSubmit?.(false);
        }}
        onFocus={props.onFocus}
        onBlur={props.onBlur}
        value={props.value}
        readOnly
      />
    );
  },
}));
function normalizeProjection(origin: DispatcherFixture) {
  return {
    thread: { id: target.threadId },
    visibleTurnItems: [],
    runtimeRequests: [],
    ...origin,
    messages: origin.messages?.map((message) => ({ attachments: [], ...message })) ?? [],
    nodes: [
      ...origin.runs.map((run) => ({ id: "root", runId: run.id })),
      ...origin.turnItems.map(({ nodeId, runId }) => ({ id: nodeId, runId })),
    ],
  };
}

const projections = new WeakMap<DispatcherFixture, ReturnType<typeof normalizeProjection>>();
function threadDetail() {
  const origin = mocks.origin;
  let projection = origin && projections.get(origin);
  if (origin && !projection) {
    projection = normalizeProjection(origin);
    projections.set(origin, projection);
  }
  return {
    data: Option.fromUndefinedOr(projection),
    status: origin ? "live" : "empty",
    error: Option.none(),
    history: {
      hasMoreHistory: mocks.hasEarlierHistory,
      historyCursor: mocks.hasEarlierHistory ? "earlier" : null,
      loading: false,
      error: null,
    },
  };
}

const testRegistry = AtomRegistry.make();

function syncDraftsAtom() {
  if (mocks.composerDraftsAtom) testRegistry.set(mocks.composerDraftsAtom, { ...drafts });
}

function readPreferences(recoveries = mocks.recoveries): Preferences {
  return {
    manualThreadOverride: mocks.manualOverride,
    ...(mocks.failoverOrder ? { dispatcherFailoverOrder: mocks.failoverOrder } : {}),
    ...(mocks.savedTarget ? { mobileOrchestratorTarget: mocks.savedTarget } : {}),
    mobileDispatcherRecoveries: recoveries,
    mobileOrchestratorAnswers: [...mocks.answers, ...mocks.dismissedAnswers],
    mobileOrchestratorNoticeDismissals: mocks.noticeDismissals,
    mobileOrchestratorReplies: mocks.replies,
  };
}

vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: (atom: Atom.Atom<unknown> | string) => {
      if (atom === "origin-detail") return threadDetail();
      if (atom === "queued-by-thread") return mocks.outbox;
      if (atom === "acknowledged-rows") return [];
      if (atom === "workspace-environments")
        return [
          {
            environmentId: target.environmentId,
            connectionState: mocks.connected ? "connected" : "disconnected",
          },
        ];
      if (atom === mocks.composerDraftsAtom) return drafts;
      return atom === structuredSubmissionsAtom ? testRegistry.get(atom) : thread;
    },
    set: <A,>(atom: Atom.Writable<A>, value: A) => testRegistry.set(atom, value),
  },
}));
vi.mock("../../state/composer-attachment-uploads", () => ({
  composerAttachmentUploadsAtom: () => ({}),
}));
vi.mock("../../state/entities", () => ({
  resolveThreadLink: () => routedTarget,
  useProject: () => undefined,
  useThreadShell: (ref: ScopedThreadRef | null) =>
    ref && !mocks.missingShell
      ? presentThreadShell(
          ref.environmentId,
          makeRawThreadShell({
            id: ref.threadId,
            title:
              ref.threadId === newTarget.threadId
                ? "Fresh dispatcher"
                : ref.threadId === routedTarget.threadId
                  ? "Laptop chat"
                  : "Dispatcher",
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
  useLinkedEnvironmentNameReader: () => (target: string) =>
    mocks.linkedReader && target === routedTarget.environmentId ? "Laptop" : undefined,
}));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: function useMobilePreferences() {
    return AsyncResult.success(readPreferences(useContext(recoveryState)));
  },
  saveMobilePreferences: mocks.savePreferences,
}));
vi.mock("../../state/presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  // No environment presentation is known, matching the empty presentation map used before.
  const unknownPresentation = Atom.make(undefined);
  return {
    useEnvironmentPresentation: () => ({}),
    environmentPresentations: { presentationAtom: () => unknownPresentation },
  };
});
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({}) }));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => mocks.canOperate,
  useEnvironmentScope: () => mocks.canOperate,
  useEnvironmentScopeDenied: () => false,
  useEnvironmentsWithScope: (_environments: unknown, scope: string) =>
    new Set(
      scope === "orchestration:read" || mocks.canOperate
        ? [target.environmentId, routedTarget.environmentId]
        : [],
    ),
}));
vi.mock("../../state/thread-composer-error", () => ({
  clearThreadComposerError: vi.fn(),
  threadComposerErrorsAtom: () => ({}),
}));
vi.mock("../../state/thread-outbox", () => ({
  enqueueThreadOutboxMessage: fallbackAction.enqueue,
  threadOutboxRevision: vi.fn(),
  threadOutboxManager: {
    load: async () => true,
    queuedMessagesByThreadKeyAtom: "queued-by-thread",
  },
}));
vi.mock("../../state/acknowledged-thread-messages", () => ({
  acknowledgedThreadMessagesAtom: "acknowledged-rows",
}));
vi.mock("expo-sqlite/kv-store", () => ({
  default: {
    getItem: async (key: string) => mocks.cadenceStorage.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      mocks.cadenceStorage.set(key, value);
    },
    removeItem: async (key: string) => {
      mocks.cadenceStorage.delete(key);
    },
  },
}));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: { threadShellAtom: vi.fn() },
  startOpeningEnvironmentThread: vi.fn(),
  threadFamilies: {},
  threadEnvironment: {
    loadEarlierHistory: mocks.loadHistory,
    create: mocks.create,
    respondToUserInput: mocks.respond,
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
vi.mock("../../state/use-composer-drafts", async () => {
  const { Atom } = await import("effect/reactivity");
  const composerDraftsAtom = Atom.make<Record<string, ComposerDraft>>({});
  mocks.composerDraftsAtom = composerDraftsAtom;
  return {
    assignOrchestratorDraft: mocks.assignDraft,
    flushComposerDrafts: async () => {},
    composerDraftsAtom,
    composerDraftsLoadedAtom: () => true,
    getComposerDraftSnapshot: readDraft,
    dismissOrchestratorFailure: (key: string, messageId: MessageId, clearContent = false) => {
      const draft = drafts[key];
      if (draft?.orchestratorFailure?.messageId !== messageId) return;
      drafts[key] = clearContent ? emptyDraft : { ...draft, orchestratorFailure: undefined };
      syncDraftsAtom();
      for (const listener of draftListeners) listener();
    },
    restoreComposerDraftSnapshotState: (
      current: Record<string, ComposerDraft>,
      key: string,
      draft: ComposerDraft,
    ) => ({ ...current, [key]: draft }),
    updateComposerDrafts: (
      update: (current: Record<string, ComposerDraft>) => Record<string, ComposerDraft>,
    ) => {
      drafts = update(drafts);
      syncDraftsAtom();
      for (const listener of draftListeners) listener();
    },
    clearComposerDraft: (key: string) => {
      delete drafts[key];
      syncDraftsAtom();
      for (const listener of draftListeners) listener();
    },
    setComposerDraftText: (key: string, value: string) => {
      drafts[key] = { ...readDraft(key), text: value };
      syncDraftsAtom();
      for (const listener of draftListeners) listener();
    },
    useComposerDraft: (key: string | null) =>
      useSyncExternalStore(subscribeDrafts, () => readDraft(key)),
    useComposerDraftResetGeneration: () => () => 0,
    useComposerDraftSelection: () => undefined,
    useComposerDraftSettings: () => mocks.modelSettings,
    updateComposerDraftSettings: (_key: string, settings: typeof mocks.modelSettings) => {
      mocks.modelSettings = settings;
    },
  };
});
vi.mock("../../state/use-remote-environment-registry", () => ({
  useSavedRemoteConnections: () => ({ savedConnectionsById: {} }),
  useRemoteEnvironmentRuntime: () => ({
    connectionState: mocks.connected ? "connected" : "disconnected",
    serverConfig: mocks.connected
      ? {
          providers: mocks.quickOptions
            ? [
                {
                  instanceId: thread.modelSelection.instanceId,
                  models: [
                    {
                      slug: thread.modelSelection.model,
                      capabilities: {
                        optionDescriptors: [
                          {
                            type: "select",
                            id: "reasoningEffort",
                            label: "Reasoning",
                            options: [{ id: "high", label: "High" }],
                          },
                          { type: "boolean", id: "fastMode", label: "Speed" },
                        ],
                      },
                    },
                  ],
                },
              ]
            : [],
          environment: { capabilities: { workstreamsPersonal: true } },
        }
      : null,
  }),
}));
vi.mock("../../state/use-thread-outbox", () => ({
  dispatchingQueuedMessageIdsAtom: () => mocks.dispatching,
  useThreadOutboxMessages: () => mocks.outbox,
}));
vi.mock("../../state/workspace", () => ({
  workspaceConnections: { environmentsAtom: "workspace-environments" },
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

vi.mock("./clarificationReplyStore", () => ({
  saveClarificationReply: mocks.saveReply,
  dismissClarificationReply: async () => {},
}));
vi.mock("./dispatcherRecoveryStore", () => ({
  // The dispatcherFailure tests cover how saved requests follow a replacement.
  useFollowRecoveredRequests: () => {},
  updateDispatcherRecoveries: async (
    update: (records: readonly DispatcherRecovery[]) => readonly DispatcherRecovery[],
  ) => {
    mocks.recoveries = update(mocks.recoveries);
  },
}));
// These tests exercise composing for a selected target. The failover tests cover host resolution.
vi.mock("./dispatcherSync", () => ({
  bindDispatcher: mocks.bindSlot,
  rotateDispatcher: mocks.rotateSlot,
  dispatcherSlotsEnabled: () => !mocks.manualOverride,
  readObservedDispatcherSlot: () => mocks.dispatcherSlot,
  useDispatcherSlots: () => ({
    target:
      mocks.dispatcherUnavailable || mocks.manualOverride ? null : (mocks.savedTarget ?? null),
    setupEnvironmentId: null,
    awaitingEnvironmentId: null,
    hosts: [
      {
        environmentId: target.environmentId,
        reachable: mocks.connected && mocks.canOperate,
        supported: mocks.dispatcherSlot !== undefined,
        slot: mocks.dispatcherSlot,
        readiness: mocks.dispatcherUnavailable ? "failed" : "ready",
      },
    ],
    order: mocks.syncedOrder ?? [target.environmentId],
  }),
}));
vi.mock("../../state/queries", () => ({ useTurnItemDetail: () => ({}) }));
vi.mock("../../state/orchestration", () => ({ orchestrationEnvironment: { turnItem: vi.fn() } }));
vi.mock("../../features/threads/useOpenLinkedThread", () => ({
  useOpenLinkedThread: () => (ref: ScopedThreadRef) =>
    mocks.dispatch(StackActions.push("Thread", ref)),
  useOpenLinkedThreadRead:
    () => (ref: ScopedThreadRef, linked: { viaEnvironmentId: string; label: string }) =>
      mocks.dispatch(StackActions.push("LinkedThread", { ...ref, ...linked })),
}));
vi.mock("./useMains", () => ({ useMains: () => mocks.mains }));
vi.mock("../../components/ui/FitSheet", () => ({
  FitSheet: ({ header, children }: { header: ReactNode; children: ReactNode }) => (
    <section role="dialog">
      {header}
      {children}
    </section>
  ),
}));
vi.mock("../../components/ui/SheetHeader", () => ({
  SheetHeader: ({ title }: { title: string }) => <h2>{title}</h2>,
}));
vi.mock("./NewDispatcherProjectPicker", () => ({
  NewDispatcherProjectPicker: ({
    onCreate,
    manual,
  }: {
    manual?: boolean;
    onCreate: (
      project: { environmentId: typeof target.environmentId; id: ProjectId },
      settings: {
        modelSelection: typeof thread.modelSelection;
        runtimeMode: "approval-required";
      },
      hostChoosesModel: boolean,
    ) => void;
  }) => (
    <button
      onClick={() =>
        onCreate(
          { environmentId: target.environmentId, id: ProjectId.make("project-1") },
          { modelSelection: thread.modelSelection, runtimeMode: "approval-required" },
          mocks.hostChoosesModel,
        )
      }
    >
      {manual ? "Create thread" : "Create dispatcher"}
    </button>
  ),
}));
vi.mock("./useOrchestratorAnswers", () => ({
  useOrchestratorAnswers: () => ({ notices: mocks.answers, dismiss: mocks.dismissAnswer }),
}));
vi.mock("./OrchestratorHiddenShelf", () => ({ OrchestratorHiddenShelf: () => null }));
vi.mock("./draftSubmission", () => ({
  storeOrchestratorRequest: mocks.storeRequest,
  editSavedOrchestratorRequest: vi.fn(),
}));
vi.mock("./pastedImages", () => ({ attachOrchestratorPastedImages: vi.fn() }));
vi.mock("./useOrchestratorQueues", () => ({
  orchestratorViewAtom: {},
  useOrchestratorQueues: () => {
    mocks.screenRenders += 1;
    return {
      threads: [thread, manualThread],
      hideThread: mocks.hideThread,
      queues: {
        done: { visible: mocks.completedThread ? [mocks.completedThread] : [], hidden: [] },
        input: {
          visible: mocks.pendingInput
            ? [
                presentThreadShell(
                  mocks.pendingInput.environmentId,
                  makeRawThreadShell({ id: mocks.pendingInput.threadId }),
                ),
              ]
            : [],
          hidden: [],
        },
      },
    };
  },
}));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  mocks.keyboardShowing = false;
  mocks.keyboardTranslation = 0;
  mocks.screenFocused = true;
  mocks.pendingInput = null;
  mocks.mains = null;
  mocks.completedThread = null;
  mocks.linkedReader = false;
  mocks.blocked = false;
  mocks.canOperate = true;
  mocks.savedTarget = target;
  mocks.manualOverride = undefined;
  mocks.failoverOrder = undefined;
  mocks.hostChoosesModel = false;
  mocks.dispatcherUnavailable = false;
  mocks.bindSlot.mockReset();
  mocks.rotateSlot.mockReset();
  mocks.recoveries = [];
  mocks.noticeDismissals = [];
  mocks.statusSwipeEnabled = true;
  mocks.dispatcherSlot = undefined;
  mocks.syncedOrder = undefined;
  mocks.answers = [];
  mocks.dismissedAnswers = [];
  mocks.outbox = {};
  mocks.origin = undefined;
  mocks.hasEarlierHistory = false;
  mocks.loadHistory.mockReset().mockResolvedValue(AsyncResult.success({ _tag: "loaded" }));
  mocks.modelSettings = {};
  mocks.quickOptions = false;
  mocks.dispatching = {};
  mocks.window = { height: 667, width: 375, fontScale: 1 };
  mocks.cadenceStorage.clear();
  mocks.copyText.mockReset().mockResolvedValue(true);
  mocks.dispatch.mockReset();
  mocks.goBack.mockReset();
  mocks.answerInput.mockReset();
  mocks.prepare.mockReset();
  mocks.dispatchPrepared.mockReset();
  mocks.connected = true;
  mocks.missingShell = false;
  mocks.replies = [];
  testRegistry.reset();
  mocks.respond.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  mocks.saveReply.mockReset().mockImplementation(async (reply) => {
    mocks.replies = [...mocks.replies, reply];
  });
  mocks.create.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  mocks.savePreferences
    .mockReset()
    .mockImplementation(
      async (update: {
        optimistic?: false;
        transform: (current: Preferences) => Partial<Preferences>;
      }) => {
        const value = update.transform(readPreferences());
        if (value.mobileOrchestratorTarget) {
          expect(update.optimistic).toBe(false);
          mocks.savedTarget = {
            environmentId: EnvironmentId.make(value.mobileOrchestratorTarget.environmentId),
            threadId: ThreadId.make(value.mobileOrchestratorTarget.threadId),
          };
        }
        if ("manualThreadOverride" in value) {
          expect(update.optimistic).toBe(false);
          mocks.manualOverride = value.manualThreadOverride;
        }
        if (value.dispatcherFailoverOrder) mocks.failoverOrder = value.dispatcherFailoverOrder;
        if (value.mobileOrchestratorNoticeDismissals) {
          mocks.noticeDismissals = value.mobileOrchestratorNoticeDismissals;
        }
        return AsyncResult.success({ ...readPreferences(), ...value });
      },
    );
  mocks.drag = undefined;
  mocks.swipeEnd = undefined;
  mocks.dismissModal = undefined;
  mocks.keyboardFrameHeight = null;
  mocks.screenRenders = 0;
  mocks.footerRenders = 0;
  for (const key of Object.keys(drafts)) delete drafts[key];
  syncDraftsAtom();
});
afterEach(() => vi.unstubAllGlobals());

function mountScreen() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (active = true, state?: NavigationState) => {
    syncDraftsAtom();
    const top = state?.routes[state.index];
    root.render(
      <RegistryContext value={testRegistry}>
        <navigationState.Provider value={state}>
          <NativeWorkspaceTabActivityContext value={{ active, isActive: () => active }}>
            <screenState.Provider
              value={{
                keyboardShowing: mocks.keyboardShowing,
                keyboardTranslation: mocks.keyboardTranslation,
                screenFocused: top ? top.name === "Home" : mocks.screenFocused,
              }}
            >
              <recoveryState.Provider value={mocks.recoveries}>
                <MobileOrchestratorScreen />
              </recoveryState.Provider>
            </screenState.Provider>
          </NativeWorkspaceTabActivityContext>
          {top &&
          (top.name === dispatcherRoute ||
            top.name === linkedRoute ||
            (android && active && top.name === "Thread")) ? (
            <OrchestratorDirectThreadScreen
              route={top as ComponentProps<typeof OrchestratorDirectThreadScreen>["route"]}
            />
          ) : null}
        </navigationState.Provider>
      </RegistryContext>,
    );
  };
  act(() => render());
  return {
    render: (active = true) => act(() => render(active)),
    renderNavigation: render,
    container,
    click: (label: string) => act(() => button(container, label)!.click()),
    editor: () => container.querySelector("textarea")!,
    hide: () => container.querySelector<HTMLButtonElement>('[aria-label="Hide keyboard"]'),
    sends: () => Array.from(container.querySelectorAll<HTMLButtonElement>('[aria-label="Send"]')),
    [Symbol.dispose]: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

function ownerMessage(number: number, body: string): OrchestrationV2ConversationMessage {
  const at = DateTime.makeUnsafe(`2026-12-02T09:${String(number).padStart(2, "0")}:00Z`);
  return {
    id: MessageId.make(`history-${number}`),
    threadId: target.threadId,
    createdBy: "user",
    creationSource: "mobile",
    runId: null,
    nodeId: null,
    role: "user",
    text: body,
    attachments: [],
    streaming: false,
    createdAt: at,
    updatedAt: at,
  };
}

describe("dispatcher preamble in the composer", () => {
  it("uses persisted cadence after the historical full preamble pages out", async () => {
    drafts[draftKey] = { text, attachments: [] };
    const legacy = orchestratorRequest("Old request", "legacy").replace(
      /(?<=legacy\n)[\s\S]*?(?=\n\n)/,
      "Use the Jones Code thread and Workstream tools to resolve the destination.",
    );
    const messages = [ownerMessage(1, legacy)];
    using screen = mountScreen();
    for (let number = 2; number <= 26; number++) {
      mocks.origin = { messages: messages.slice(-10), runs: [], turnItems: [] };
      mocks.hasEarlierHistory = messages.length > 10;
      screen.render();
      await act(async () => screen.sends()[0]!.click());
      const queued = mocks.storeRequest.mock.lastCall![2];
      expect(classifyOrchestratorPreamble(queued.text)).toBe(number === 26 ? "full" : "short");
      // Create a distinct ID for each accepted message, since the test UUID is fixed.
      messages.push(
        ownerMessage(number, queued.text.replaceAll("fixture-id", `request-${number}`)),
      );
    }
    expect(mocks.cadenceStorage.size).toBe(1);
  });

  it("recovers a nested editor draft and refreshes on a fresh device with paged history", async () => {
    const nested = orchestratorRequest(orchestratorRequest(text, "inner"), "outer");
    drafts[draftKey] = { text: nested, attachments: [] };
    mocks.dispatcherSlot = readySlot;
    mocks.origin = {
      messages: [ownerMessage(2, orchestratorRequest("Earlier", "earlier", undefined, "short"))],
      runs: [],
      turnItems: [],
    };
    mocks.hasEarlierHistory = true;
    using screen = mountScreen();
    await act(async () => screen.sends()[0]!.click());
    const [, original, queued] = mocks.storeRequest.mock.lastCall!;
    expect(original).toBe(nested);
    expect(queued.dispatcherSlotRequest).toBe(true);
    expect(classifyOrchestratorPreamble(queued.text)).toBe("full");
    expect(readOrchestratorRequest(queued.text)).toEqual({ id: "fixture-id", text });
  });

  it("promotes a queued short when the prerequisite full moves back to draft", async () => {
    drafts[draftKey] = { text, attachments: [] };
    const pending = {
      ...target,
      messageId: MessageId.make("pending-full"),
      commandId: CommandId.make("pending-full"),
      text: orchestratorRequest("Establish routing", "pending-full"),
      createdAt: "2026-12-02T09:00:00Z",
      fromOrchestrator: true,
      issuance: { state: "unissued" },
      attachments: [],
    } satisfies QueuedThreadMessage;
    const key = `${target.environmentId}:${target.threadId}`;
    mocks.outbox = { [key]: [pending] };
    using screen = mountScreen();
    await act(async () => screen.sends()[0]!.click());
    const short = mocks.storeRequest.mock.lastCall![2];
    expect(classifyOrchestratorPreamble(short.text)).toBe("short");
    mocks.outbox = { [key]: [pending, short] };
    expect(await revalidateDispatcherPreamble(short)).toBe(short.text);
    drafts[draftKey] = { text, attachments: [], lastOrchestratorRecoveryId: pending.messageId };
    const promoted = await revalidateDispatcherPreamble(short);
    expect(classifyOrchestratorPreamble(promoted)).toBe("full");
    expect(readOrchestratorRequest(promoted)).toEqual(readOrchestratorRequest(short.text));
    expect(mocks.cadenceStorage.size).toBe(0);
  });
});

describe("Orchestrator keyboard dismissal", () => {
  it("covers only the strip behind the keyboard, following its height, while the composer shows", () => {
    using screen = mountScreen();
    const backdrop = () =>
      screen.container.querySelector<HTMLElement>('[data-testid="orchestrator-keyboard-backdrop"]');
    if (android) {
      for (const height of [0, 128, 320, 0]) {
        mocks.keyboardTranslation = -height;
        screen.render();
        expect(backdrop()).toBeNull();
        expect(screen.editor()).not.toBeNull();
      }
      return;
    }
    expect(backdrop()?.style.height).toBe("0px");
    for (const height of [128, 320, 0]) {
      mocks.keyboardTranslation = -height;
      screen.render();
      expect(backdrop()?.style.height).toBe(`${height}px`);
    }
    expect(backdrop()?.style.pointerEvents).toBe("none");
    expect(backdrop()?.classList.contains("bg-screen")).toBe(true);
    screen.render(false);
    expect(backdrop()).toBeNull();
  });

  it("shows Hide keyboard on editor focus and keeps the single Send arrow disabled for an empty draft", () => {
    using screen = mountScreen();
    expect(screen.hide()).toBeNull();
    expect(screen.sends().map((send) => send.disabled)).toEqual([true]);

    act(() => screen.editor().focus());
    act(() => screen.hide()!.click());

    expect(mocks.blur).toHaveBeenCalledOnce();
    expect(mocks.dismiss).toHaveBeenCalledOnce();
    expect(screen.hide()).toBeNull();
    expect(screen.editor().value).toBe("");
    expect(screen.sends().map((send) => send.disabled)).toEqual([true]);
    act(() => screen.sends().forEach((send) => send.click()));
    expect(mocks.storeRequest).not.toHaveBeenCalled();
  });

  it("preserves a multiline draft and pasted image before using the Send arrow", async () => {
    drafts[draftKey] = { text, attachments: [image] };
    mocks.keyboardShowing = true;
    using screen = mountScreen();

    expect(screen.sends().map((send) => send.disabled)).toEqual([false]);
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

    await act(async () => screen.sends()[0]!.click());
    expect(mocks.flushPendingInput).toHaveBeenCalledOnce();
    expect(mocks.storeRequest).toHaveBeenCalledExactlyOnceWith(
      draftKey,
      text,
      expect.objectContaining({ attachments: [image], fromOrchestrator: true }),
    );
  });

  it("grows with native measurements, shrinks on clear and submits only on the keyboard shortcut", async () => {
    using screen = mountScreen();
    const editor = screen.editor();
    const type = (value: string) =>
      act(() => {
        editor.value = value;
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      });
    const enter = (metaKey: boolean) =>
      act(async () => {
        editor.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", metaKey, bubbles: true }),
        );
      });
    expect(editor.parentElement?.style.height).toBe("56px");
    type("First\nSecond\nThird");
    expect(editor.parentElement?.style.height).toBe("88px");
    type("");
    expect(editor.parentElement?.style.height).toBe("56px");
    type(text);
    await enter(false);
    expect(mocks.storeRequest).not.toHaveBeenCalled();
    await enter(true);
    expect(mocks.storeRequest).toHaveBeenCalledExactlyOnceWith(
      draftKey,
      text,
      expect.objectContaining(target),
    );
  });

  it("sends an attachment-only draft once from the single composer action", async () => {
    drafts[draftKey] = { text: "", attachments: [image] };
    using screen = mountScreen();
    expect(screen.sends()).toHaveLength(1);
    await act(async () => {
      screen.sends()[0]!.click();
      screen.sends()[0]!.click();
    });
    expect(mocks.storeRequest).toHaveBeenCalledExactlyOnceWith(
      draftKey,
      "",
      expect.objectContaining({ ...target, attachments: [image] }),
    );
  });

  it.each([
    [320, 1],
    [375, 1.8],
  ])(
    "keeps one dispatcher action and saved options at %i points and %f scale",
    async (width, fontScale) => {
      mocks.window = { height: 667, width, fontScale };
      mocks.quickOptions = true;
      drafts[draftKey] = { text, attachments: [] };
      using screen = mountScreen();
      expect(screen.container.querySelectorAll('[aria-label="Open Dispatcher"]')).toHaveLength(1);
      expect(button(screen.container, "Reasoning, High")).toBeUndefined();
      screen.click("Model options");
      expect(button(screen.container, "Model options")?.getAttribute("aria-expanded")).toBe("true");
      screen.click("Speed, Fast");
      screen.click("Model options");
      expect(button(screen.container, "Speed, Fast")).toBeUndefined();
      screen.click("Model options");
      expect(button(screen.container, "Speed, Fast")?.getAttribute("aria-pressed")).toBe("true");
      screen.click("Model options");
      await act(async () => screen.sends()[0]!.click());
      expect(mocks.storeRequest.mock.lastCall?.[2].modelSelection?.options).toContainEqual({
        id: "fastMode",
        value: true,
      });
    },
  );

  it("queues text and locally owned images for the exact cold-start target", async () => {
    drafts[draftKey] = { text, attachments: [image] };
    mocks.connected = false;
    mocks.canOperate = false;
    mocks.missingShell = true;
    const write = Promise.withResolvers<void>();
    mocks.storeRequest.mockImplementationOnce(() => write.promise);
    using screen = mountScreen();
    await act(async () => screen.sends()[0]!.click());
    expect(mocks.storeRequest).toHaveBeenCalledExactlyOnceWith(
      draftKey,
      text,
      expect.objectContaining({ ...target, attachments: [image] }),
    );
    expect(screen.editor().value).toBe(text);
    await act(async () => write.resolve());
  });

  it("keeps a queued request accessible after choosing another dispatcher", async () => {
    mocks.connected = false;
    mocks.savedTarget = newTarget;
    mocks.outbox = {
      [`${target.environmentId}:${target.threadId}`]: [
        {
          ...target,
          messageId: MessageId.make("original-offline-message"),
          commandId: CommandId.make("original-offline-command"),
          text: orchestratorRequest("Use the original dispatcher", "original-offline-command"),
          createdAt: "2026-12-02T09:00:00Z",
          fromOrchestrator: true,
          issuance: { state: "unissued" },
          attachments: [],
        },
      ],
    };
    using screen = mountScreen();
    expect(screen.container.textContent).toContain("Other dispatcher requests and drafts");
    expect(screen.container.textContent).not.toContain("Use the original dispatcher");
    await act(async () => button(screen.container, "Dispatcher")!.click());
    expect(screen.container.textContent).toContain("Saved on device");
    expect(screen.container.textContent).toContain("Use the original dispatcher");
    expect(button(screen.container, "Move to draft")).toBeDefined();
    expect(mocks.savedTarget).toEqual(newTarget);
  });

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

function swipeOrchestrator(
  from: Element,
  translationX: number,
  translationY = 0,
  canceled = false,
  childSwipe?: () => void,
) {
  const pan = gestureDetectors.get(from.closest("[data-tab-pan]")!)!;
  const guard = gestureDetectors.get(from.closest("[data-tab-guard]")!);
  mocks.failGesture.mockClear();
  act(() => {
    if (guard?.config.enabled) guard.config.onTouchesDown?.({ handlerTag: guard.handlerTag });
    childSwipe?.();
    const blocked = mocks.failGesture.mock.calls.some(([tag]) => tag === pan.handlerTag);
    if (pan.config.enabled && !blocked) {
      pan.config.onDeactivate?.({ translationX, translationY, canceled });
    }
  });
}

function expectSelectedTab(container: HTMLElement, label: string) {
  expect(container.querySelector('[role="tab"][aria-selected="true"]')?.ariaLabel).toBe(label);
}

describe("Orchestrator tab swipes", () => {
  it("moves one tab in each direction from open page space and stops at both ends", () => {
    using screen = mountScreen();
    const swipe = (translationX: number) =>
      swipeOrchestrator(screen.container.querySelector("[data-scroll]")!, translationX);

    swipe(-64);
    expectSelectedTab(screen.container, "Input 0");
    swipe(-64);
    expectSelectedTab(screen.container, "Input 0");
    swipe(64);
    expectSelectedTab(screen.container, "Composer");
    swipe(64);
    expectSelectedTab(screen.container, "Done 0");
    swipe(64);
    expectSelectedTab(screen.container, "Done 0");
    swipe(-64);
    expectSelectedTab(screen.container, "Composer");
  });

  it("ignores short, cancelled, and vertical swipes and keeps the tab buttons working", () => {
    using screen = mountScreen();
    const page = screen.container.querySelector("[data-scroll]")!;
    swipeOrchestrator(page, -30);
    swipeOrchestrator(page, 70, 0, true);
    swipeOrchestrator(page, -5, 80);
    expectSelectedTab(screen.container, "Composer");
    expect(mocks.dismiss).not.toHaveBeenCalled();

    screen.click("Done 0");
    expectSelectedTab(screen.container, "Done 0");
    screen.click("Input 0");
    expectSelectedTab(screen.container, "Input 0");
    screen.click("Composer");
    expectSelectedTab(screen.container, "Composer");
    expect(mocks.dismiss).toHaveBeenCalled();
  });

  it("lets answer dismissals and thread hides run without a second action", () => {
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
    mocks.completedThread = presentThreadShell(
      target.environmentId,
      makeRawThreadShell({
        id: ThreadId.make("finished-thread"),
        title: "Finished thread",
        latestRunId: RunId.make("completed-run"),
        latestRunCompletedAt: DateTime.makeUnsafe("2026-12-02T09:00:00Z"),
      }),
    );
    using screen = mountScreen();

    expect(button(screen.container, "Dismiss answer notification")).toBeUndefined();
    const dismiss = button(screen.container, "Simulate full left swipe: Dismiss answer")!;
    swipeOrchestrator(dismiss, -100, 0, false, () => dismiss.click());
    expect(mocks.dismissAnswer).toHaveBeenCalledExactlyOnceWith(mocks.answers[0]);
    expectSelectedTab(screen.container, "Composer");

    screen.click("Done 1");
    const hide = button(screen.container, "Simulate full left swipe: Hide Finished thread")!;
    swipeOrchestrator(hide, -100, 0, false, () => hide.click());
    expect(mocks.hideThread).toHaveBeenCalledExactlyOnceWith("done", mocks.completedThread);
    expectSelectedTab(screen.container, "Done 1");
    swipeOrchestrator(screen.container.querySelector("[data-scroll]")!, -100);
    expectSelectedTab(screen.container, "Composer");
  });

  it("dismisses a failed send by swiping without clearing the recovered draft or changing tabs", () => {
    const message = "Unsent draft from the disconnected dispatcher";
    drafts[draftKey] = {
      text: message,
      attachments: [],
      orchestratorFailure: {
        text: message,
        messageId: MessageId.make("rejected"),
        reason: "Delivery was rejected",
      },
    };
    using screen = mountScreen();

    const recoveryCard = button(screen.container, "Show or hide the full message")!;
    swipeOrchestrator(recoveryCard, -64);
    swipeOrchestrator(screen.editor(), 64);
    expect(screen.container.textContent).toContain("Send failed · Draft recovered");
    const dismiss = button(screen.container, "Simulate full left swipe: Dismiss failed send")!;
    swipeOrchestrator(dismiss, -250, 0, false, () => dismiss.click());
    expect(screen.container.textContent).not.toContain("Send failed · Draft recovered");
    expectSelectedTab(screen.container, "Composer");
    expect(screen.editor().value).toBe(message);
    swipeOrchestrator(screen.container.querySelector("[data-scroll]")!, -64);
    expectSelectedTab(screen.container, "Input 0");
  });

  it("retains the same unsent reply, attachment, and editor across swipes and taps", async () => {
    const answer = {
      ...target,
      kind: "answer",
      direct: true,
      requestId: "reply-request",
      title: "An answer to keep replying to",
      preview: "Answer preview",
      markdown: "Answer body",
      answeredAt: 0,
    } satisfies AnswerNotice;
    mocks.answers = [answer];
    const replyKey = answerReplyDraftKey({
      ...answer,
      originTitle: "Dispatcher",
      excerpt: answer.preview,
    });
    using screen = mountScreen();
    await act(async () => button(screen.container, "Open the full answer")!.click());
    await act(async () => button(screen.container, "Reply")!.click());
    await act(async () => mocks.dismissModal?.());
    drafts[replyKey] = { ...drafts[replyKey]!, text, attachments: [image] };
    screen.render();
    const editor = screen.editor();
    const before = drafts[replyKey];
    expect(before?.orchestratorAnswerReply?.binding.requestId).toBe(answer.requestId);

    for (const [direction, destination] of [
      [64, "Done 0"],
      [-64, "Input 0"],
    ] as const) {
      swipeOrchestrator(screen.container.querySelector("[data-scroll]")!, direction);
      expectSelectedTab(screen.container, destination);
      swipeOrchestrator(screen.container.querySelector("[data-scroll]")!, -direction);
      expectSelectedTab(screen.container, "Composer");
      expect(screen.editor()).toBe(editor);
      expect(screen.editor().value).toBe(text);
      expect(screen.container.textContent).toContain(image.name);
      expect(screen.container.textContent).toContain("Replying to Dispatcher");
      expect(drafts[replyKey]).toBe(before);
    }
    screen.click("Done 0");
    screen.click("Composer");
    expect(screen.editor().value).toBe(text);
    expect(drafts[replyKey]).toBe(before);
    expect(mocks.blur).toHaveBeenCalled();
    expect(mocks.storeRequest).not.toHaveBeenCalled();
  });
});

function dispatcherReceiptFixture(pendingInput: ScopedThreadRef) {
  const runId = RunId.make("routing-run");
  const messageId = MessageId.make("routing-message");
  const nodeId = NodeId.make("root");
  const now = DateTime.makeUnsafe("2026-11-30T00:00:00Z");
  mocks.pendingInput = pendingInput;
  mocks.origin = {
    messages: [
      {
        id: messageId,
        runId,
        role: "user",
        createdBy: "user",
        creationSource: "mobile",
        attachments: [],
        text: orchestratorRequest("Route a request", "routing-request"),
        threadId: target.threadId,
      },
    ],
    runs: [
      {
        id: runId,
        threadId: target.threadId,
        userMessageId: messageId,
        ordinal: 1,
        rootNodeId: nodeId,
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
    runtimeRequests:
      pendingInput.threadId === target.threadId
        ? [
            {
              id: RuntimeRequestId.make("receipt-input"),
              nodeId,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: { type: "message" },
              createdAt: now,
              resolvedAt: null,
            },
          ]
        : [],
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
    routeNames: ["Home", dispatcherRoute, "Thread", "LinkedThread"],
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
    if (mocks.origin?.runtimeRequests) {
      mocks.origin = {
        ...mocks.origin,
        runtimeRequests: mocks.origin.runtimeRequests.map((request) => ({
          ...request,
          status: "resolved",
        })),
      };
    }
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

describe("watched mains", () => {
  it("shows one icon beside the Dispatcher and replaces its list with the chosen thread", () => {
    const row = (name: string, fields: Partial<MainRow>): MainRow => ({
      key: name,
      name,
      state: "green",
      doubt: null,
      lastSeenRed: false,
      action: null,
      threadRef: routedTarget,
      runUrl: null,
      failure: null,
      redSince: null,
      asOf: "2026-12-01T00:00:00Z",
      checkedAt: "2026-12-01T00:00:00Z",
      ...fields,
    });
    {
      using screen = mountScreen();
      expect(screen.container.querySelector('[aria-label^="Mains"]')).toBeNull();
    }
    mocks.mains = {
      tone: "red",
      red: [row("atlas", { state: "red", action: "needs_you", failure: "Server tests" })],
      unknown: [row("comet", { state: "unknown", doubt: "stale", threadRef: null })],
      green: [],
      oldestAsOf: null,
      lastCheckedAt: "2026-12-01T00:00:00Z",
    };
    using screen = mountScreen();
    screen.click("Mains: 1 broken, 1 can't be checked");
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith("OrchestratorMains");

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    act(() => root.render(<OrchestratorMainsSheet />));
    expect(container.querySelector("h2")?.textContent).toBe("1 broken");
    const [atlas, comet] = Array.from(container.querySelectorAll("button"));
    expect(atlas!.getAttribute("aria-label")).toMatch(
      /^atlas, Server tests · red · .*, Needs you$/,
    );
    expect(comet!.getAttribute("aria-label")).toMatch(/^comet, Can't check · checks stopped/);
    expect(comet!.disabled).toBe(true);
    act(() => atlas!.click());
    expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith(
      StackActions.replace(dispatcherRoute, routedTarget),
    );
    act(() => root.unmount());
    container.remove();
  });
});

describe("direct Orchestrator thread navigation", () => {
  it.each([
    { label: "Open Dispatcher", destination: target, answer: false },
    { label: "Open Dispatcher", destination: target, answer: true },
    { label: "Open Thread", destination: routedTarget, answer: false },
    { label: "Open Thread", destination: routedTarget, answer: true },
  ])(
    "returns from $label to the same Composer with answer submitted $answer",
    ({ label, destination, answer }) => {
      dispatcherReceiptFixture(destination);
      using screen = mountNavigationScreen();
      const scroll = screen.container.querySelector<HTMLElement>("[data-scroll]")!;
      scroll.scrollTop = 87;
      expect(scroll.textContent).toContain("Route a request");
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
        {
          name: android && label === "Open Thread" ? "Thread" : dispatcherRoute,
          params: destination,
        },
      ]);
      expect(stack.overlays).toEqual([]);
      expect(orchestratorDirectThreadOptions.gestureEnabled).toBe(true);
      expect(screen.container.querySelector("[data-thread]")?.getAttribute("data-thread")).toBe(
        destination.threadId,
      );
      if (android && label === "Open Thread") {
        expect(workspaceSelectionsIn(state.routes, {}).threads).toMatchObject(destination);
      } else expect(workspaceSelectionsIn(state.routes, {})).toEqual({});

      if (answer) screen.click("Answer input");
      screen.nativeBack();
      expect(screen.state().routes).toEqual([screen.home]);
      expect(screen.container.querySelector("[data-thread]")).toBeNull();
      // Only the iOS direct route keeps the status list mounted while covered.
      const returned = screen.container.querySelector<HTMLElement>("[data-scroll]")!;
      if (android) expect(returned).not.toBe(scroll);
      else expect(returned).toBe(scroll);
      expect(returned.scrollTop).toBe(android ? 0 : 87);
      expect(returned.textContent).toContain("Route a request");
      expect(button(screen.container, answer ? "Input 0" : "Input 1")).toBeDefined();
      if (destination === target) {
        expect(returned.textContent).toContain(
          answer ? "Dispatcher is working" : "Dispatcher needs your input",
        );
      }
    },
  );

  it("pops the scoped card on X and keeps a later Threads selection in normal history", () => {
    using screen = mountNavigationScreen();
    screen.click("Open Dispatcher");
    screen.click("Close thread");
    expect(mocks.goBack).toHaveBeenCalledOnce();
    expect(screen.state().routes).toEqual([screen.home]);
    screen.openFromThreads(routedTarget);
    expect(screen.state().routes.map((route) => route.name)).toEqual(["Home", "Thread"]);
    expect(workspaceSelectionsIn(screen.state().routes, {}).threads).toMatchObject(routedTarget);
    screen.nativeBack();
    expect(screen.state().routes).toEqual([screen.home]);
    expect(button(screen.container, "Open Dispatcher")).toBeUndefined();
  });

  it("restores the selected Answer sheet and its scroll after opening a linked read-only thread", async () => {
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
    await act(async () => button(screen.container, "Open the full answer")!.click());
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
      name: linkedRoute,
      params: { ...routedTarget, viaEnvironmentId: target.environmentId, label: "Laptop" },
    });
    screen.nativeBack();
    if (android) {
      expect(screen.container.querySelector('[role="dialog"]')).toBeNull();
      await act(async () => button(screen.container, "Open the full answer")!.click());
    }
    expect(screen.container.querySelector('[role="dialog"]')?.textContent).toContain("Dispatcher");
    expect(
      screen.container
        .querySelector('[role="dialog"] [data-scroll]')
        ?.getAttribute("data-content-offset"),
    ).toBe(android ? null : "63");
  });
});

describe("Orchestrator answer replies", () => {
  it("reopens and submits an existing review draft without exposing a layout switch", async () => {
    const answer = {
      ...target,
      kind: "answer",
      direct: true,
      requestId: "original-answer-request",
      title: "Build answer",
      preview: "Build answer",
      markdown: "**Passed.**",
      answeredAt: 1,
    } satisfies AnswerNotice;
    const binding = {
      ...target,
      requestId: answer.requestId,
      originTitle: "Dispatcher",
      excerpt: answer.title,
    };
    const tabsBinding = { ...binding, matchingVariant: "tabs" } as const;
    const tabsKey = answerReplyDraftKey(tabsBinding);
    mocks.answers = [answer];
    drafts[draftKey] = { text: "Ordinary draft", attachments: [] };
    drafts[tabsKey] = {
      text: "Saved reply",
      attachments: [],
      orchestratorAnswerReply: { binding: tabsBinding },
    };
    using screen = mountScreen();
    expect(screen.container.textContent).not.toMatch(/S2 review|Version [AB]/);
    expect(screen.editor().value).toBe("Ordinary draft");
    await act(async () => button(screen.container, "Open the full answer")!.click());
    await act(async () => button(screen.container, "Reply")!.click());
    await act(async () => mocks.dismissModal?.());
    expect(screen.editor().value).toBe("Saved reply");
    await act(async () => screen.sends()[0]!.click());
    const [submittedKey, , queued] = mocks.storeRequest.mock.calls[0] as [
      string,
      string,
      QueuedThreadMessage,
    ];
    expect(submittedKey).toBe(tabsKey);
    expect(queued).toMatchObject({ ...target, attachments: [] });
    expect(readOrchestratorRequest(queued.text)).toEqual({
      id: "fixture-id",
      text: "Saved reply",
    });
    expect(readOrchestratorAnswerReply(queued.text)).toMatchObject({
      ...binding,
      matchingVariant: "tabs",
    });
    expect(drafts[draftKey]?.text).toBe("Ordinary draft");
  });

  it("switches to the answer's dispatcher and keeps two reply drafts and the ordinary draft apart", async () => {
    const a = {
      ...target,
      kind: "answer",
      direct: true,
      requestId: "original-a",
      title: "First answer",
      preview: "First answer",
      markdown: "**First answer**",
      answeredAt: 1,
    } satisfies AnswerNotice;
    const b = {
      ...a,
      ...routedTarget,
      requestId: "original-b",
      title: "Second answer",
      markdown: "**Second answer**",
    };
    const aKey = answerReplyDraftKey({ ...a, originTitle: "Dispatcher", excerpt: a.title });
    const bKey = answerReplyDraftKey({ ...b, originTitle: "Dispatcher", excerpt: b.title });
    mocks.answers = [a, b];
    mocks.connected = false;
    drafts[draftKey] = { text: "Ordinary draft A", attachments: [] };
    drafts[orchestratorDraftKey(b)] = { text: "Ordinary draft B", attachments: [] };
    using screen = mountScreen();
    const open = async (index: number) => {
      const buttons = screen.container.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Open the full answer"]',
      );
      await act(async () => buttons[index]!.click());
    };
    const click = async (label: string) => {
      await act(async () => button(screen.container, label)!.click());
    };
    const reply = async () => {
      await click("Reply");
      await act(async () => mocks.dismissModal?.());
    };

    await open(0);
    await reply();
    expect(mocks.focus).toHaveBeenCalledOnce();
    expect(screen.editor().value).toBe("");
    act(() => {
      drafts[aKey] = { ...drafts[aKey]!, text: "Draft reply A", attachments: [image] };
      screen.render();
    });
    const firstDraft = drafts[aKey];

    await open(1);
    await click("Close");
    expect(screen.editor().value).toBe("Draft reply A");
    expect(drafts[aKey]).toBe(firstDraft);
    await open(1);
    await reply();
    expect(screen.editor().value).toBe("");
    expect(screen.container.textContent).toContain("Replying to Dispatcher");
    expect(drafts[bKey]?.orchestratorAnswerReply?.binding).toMatchObject({
      ...routedTarget,
      requestId: b.requestId,
    });
    expect(drafts[aKey]).toMatchObject({ text: "Draft reply A", attachments: [image] });
    act(() => {
      drafts[bKey] = { ...drafts[bKey]!, text: "Draft reply B" };
      screen.render();
    });

    await open(0);
    await reply();
    expect(screen.editor().value).toBe("Draft reply A");
    await open(1);
    await reply();
    expect(screen.editor().value).toBe("Draft reply B");
    await act(async () => screen.sends()[0]!.click());
    const queued = mocks.storeRequest.mock.calls[0]?.[2] as QueuedThreadMessage | undefined;
    expect(queued).toMatchObject({ ...routedTarget, attachments: [], fromOrchestrator: true });
    expect(queued?.dispatcherSlotRequest).toBeUndefined();
    expect(readOrchestratorRequest(queued!.text)).toEqual({
      id: "fixture-id",
      text: "Draft reply B",
    });
    expect(readOrchestratorAnswerReply(queued!.text)).toMatchObject({
      ...routedTarget,
      requestId: "original-b",
      excerpt: "Second answer",
    });
    await click("Remove reply");
    expect(screen.editor().value).toBe("Ordinary draft B");
    expect(drafts[draftKey]?.text).toBe("Ordinary draft A");
    expect(drafts[bKey]?.text).toBe("Draft reply B");
    expect(drafts[bKey]?.orchestratorAnswerReply?.selected).toBeUndefined();
  });
});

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
  const runtimeRequest: OrchestrationV2RuntimeRequest = {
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
  const questions: ReadonlyArray<OrchestrationV2UserInputQuestion> = [
    { id: `${name}-question`, header: "Question", question: prompt, options },
  ];
  const item = {
    id: TurnItemId.make(`${name}-item`),
    type: "user_input_request",
    requestId,
    responseMode: "message",
    questions,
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
    act(() => button(screen.container, `Needs clarification${firstText}`)!.click());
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
    act(() => button(screen.container, `Needs clarification${firstText}`)!.click());
    typeReply(screen.container, "Preview build");
    act(() => button(sheet(screen.container)!, "Close")!.click());
    act(() => button(screen.container, "Needs clarificationRoute the lint request.")!.click());
    expect(sheet(screen.container)?.textContent).toContain("Which branch?");
    expect(sheet(screen.container)?.textContent).not.toContain(firstText);
    expect(reply(screen.container).value).toBe("");
    typeReply(screen.container, "Use main.");
    const response = Promise.withResolvers<void>();
    mocks.saveReply.mockImplementationOnce(async (row) => {
      await response.promise;
      mocks.replies = [row];
    });
    const send = button(sheet(screen.container)!, "Send")!;
    act(() => {
      send.click();
      send.click();
    });
    expect(mocks.saveReply).toHaveBeenCalledExactlyOnceWith({
      ...target,
      requestId: "second-request",
      questionId: "second-question",
      originalMessageId: "second-message",
      routingRequestId: "second-routing",
      text: "Use main.",
      commandId: "fixture-id",
      state: "queued",
    });
    expect(mocks.storeRequest).not.toHaveBeenCalled();
    act(() => button(sheet(screen.container)!, "Close")!.click());
    expect(sheet(screen.container)).toBeNull();
    act(() => button(screen.container, `Needs clarification${firstText}`)!.click());
    await act(async () => response.resolve());
    expect(button(screen.container, "Needs clarificationRoute the lint request.")).toBeUndefined();
    expect(reply(screen.container).value).toBe("Preview build");
    expect(readDraft(clarificationDraftKey(target, second.runtimeRequest.id)).text).toBe("");
  });

  it("preserves the unsaved reply and inline storage failure through closing", async () => {
    showRequests(first);
    mocks.saveReply.mockRejectedValueOnce(new Error("Could not write reply"));
    using screen = mountScreen();
    act(() => button(screen.container, "View clarification")!.click());
    typeReply(screen.container, "The preview build.");
    await act(async () => button(sheet(screen.container)!, "Send")!.click());
    expect(sheet(screen.container)?.textContent).toContain("Could not save the clarification.");
    expect(reply(screen.container).value).toBe("The preview build.");
    act(() => button(sheet(screen.container)!, "Close")!.click());
    act(() => button(screen.container, "View clarification")!.click());
    expect(sheet(screen.container)?.textContent).toContain("Could not save the clarification.");
    expect(reply(screen.container).value).toBe("The preview build.");
    await act(async () => button(sheet(screen.container)!, "Send")!.click());
    expect(mocks.saveReply).toHaveBeenCalledTimes(2);
    expect(mocks.saveReply.mock.calls[0]).toEqual(mocks.saveReply.mock.calls[1]);
    expect(sheet(screen.container)).toBeNull();
  });

  it("keeps both entry points available for a choice request and offers dispatcher navigation", () => {
    showRequests(
      clarificationFixture("choices", "Route this.", "Where?", [
        { label: "Workspace", description: "Use the current workspace" },
      ]),
    );
    drafts[recoveryKey] = { text: "Unconfirmed draft", attachments: [] };
    using screen = mountNavigationScreen();
    act(() => button(screen.container, "Needs clarificationRoute this.")!.click());
    expect(sheet(screen.container)?.textContent).toContain("Where?");
    expect(sheet(screen.container)?.textContent).toContain("Use the current workspace");
    expect(button(sheet(screen.container)!, "Workspace")?.disabled).toBe(false);
    expect(sheet(screen.container)?.querySelector("textarea")).toBeNull();
    act(() => button(sheet(screen.container)!, "Close")!.click());
    act(() => button(screen.container, "View clarification")!.click());
    act(() => button(sheet(screen.container)!, "Open dispatcher")!.click());
    expect(sheet(screen.container)).toBeNull();
    expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith(
      StackActions.push(dispatcherRoute, target),
    );
    screen.nativeBack();
    if (android) {
      expect(sheet(screen.container)).toBeNull();
      screen.click("View clarification");
    }
    expect(sheet(screen.container)?.textContent).toContain("Where?");
    act(() => button(sheet(screen.container)!, "Close")!.click());
    expect(button(screen.container, "Open Dispatcher")).toBeDefined();
    act(() => button(screen.container, "Dismiss notice")!.click());
    expect(button(screen.container, "View clarification")).toBeUndefined();
    expect(mocks.saveReply).not.toHaveBeenCalled();
  });

  it.each(["mixed", "not resumable"] as const)("leaves %s questions in the dispatcher", (kind) => {
    const fixture = clarificationFixture("fallback", "Route the app work.", "Where?", [
      { label: "Workspace", description: "Use the current workspace" },
    ]);
    showRequests(
      kind === "mixed"
        ? {
            ...fixture,
            item: {
              ...fixture.item,
              questions: [...fixture.item.questions, second.item.questions[0]!],
            },
          }
        : {
            ...fixture,
            runtimeRequest: {
              ...fixture.runtimeRequest,
              responseCapability: { type: "not_resumable", reason: "Provider is gone." },
            },
          },
    );
    using screen = mountNavigationScreen();
    screen.click("View clarification");
    const modal = sheet(screen.container)!;
    expect(modal.textContent).toContain("handled in the dispatcher conversation");
    expect(button(modal, "Workspace")).toBeUndefined();
    expect(button(modal, "Send")).toBeUndefined();
    act(() => button(modal, "Open dispatcher")!.click());
    expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith(
      StackActions.push(dispatcherRoute, target),
    );
    expect(mocks.respond).not.toHaveBeenCalled();
  });

  const checkoutOptions = [
    { label: "Continue conversation only", value: "conversation", description: "Keep chatting." },
    { label: "Recreate the branch", value: "branch", description: "Restore the recorded branch." },
    { label: "Use the default branch", value: "default", description: "Start from the default." },
  ] as const;
  function showCheckout(options: OrchestrationV2UserInputQuestion["options"] = checkoutOptions) {
    const checkout = clarificationFixture(
      "checkout",
      "Resume the work.",
      "Choose how to continue.",
    );
    const steer = clarificationFixture("steered", "Later message.", "Later question.");
    showRequests(
      {
        ...checkout,
        runtimeRequest: {
          ...checkout.runtimeRequest,
          responseCapability: {
            type: "message",
            checkoutRecovery: {
              worktreePath: "/recorded/worktree",
              branch: "old-branch",
              messageId: checkout.message.id,
            },
          },
        },
        item: {
          ...checkout.item,
          questions: [
            {
              id: "checkout-recovery",
              header: "Checkout unavailable",
              question: "Choose how to continue.",
              allowCustomAnswer: false,
              options,
            },
          ],
        },
      },
      second,
    );
    mocks.origin = {
      ...mocks.origin!,
      messages: [...mocks.origin!.messages!, { ...steer.message, runId: checkout.run.id }],
    };
    return checkout;
  }

  it.each(checkoutOptions)(
    "answers $value on the saved dispatcher and suppresses only that notice while the projection catches up",
    async (option) => {
      const checkout = showCheckout([option]);
      const result = Promise.withResolvers<unknown>();
      mocks.respond.mockReturnValueOnce(result.promise);
      using screen = mountScreen();
      screen.click("Needs clarificationResume the work.");
      const choice = button(sheet(screen.container)!, option.label)!;
      act(() => {
        choice.click();
        choice.click();
      });
      expect(mocks.respond).toHaveBeenCalledExactlyOnceWith({
        environmentId: target.environmentId,
        input: {
          threadId: target.threadId,
          commandId: "fixture-id",
          requestId: checkout.runtimeRequest.id,
          answers: { "checkout-recovery": option.value },
        },
      });
      expect(button(sheet(screen.container)!, option.label)?.disabled).toBe(true);
      expect(button(sheet(screen.container)!, "Open dispatcher")?.disabled).toBe(true);

      await act(async () => result.resolve(AsyncResult.success(undefined)));
      expect(sheet(screen.container)).toBeNull();
      expect(button(screen.container, "Needs clarificationResume the work.")).toBeUndefined();
      expect(button(screen.container, "Needs clarificationRoute the lint request.")).toBeDefined();
      expect(mocks.saveReply).not.toHaveBeenCalled();
    },
  );

  it("keeps the sheet and the selected answer retryable on a command rejection", async () => {
    const checkout = showCheckout();
    mocks.respond.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          Object.assign(new Error("Worktree ownership changed."), {
            deliveryEvidence: {
              kind: "dispatch",
              status: "rejected",
              commandId: "fixture-id",
              threadId: target.threadId,
              commandType: "runtime-request.respond",
            },
          }),
        ),
      ),
    );
    using screen = mountScreen();
    screen.click("Needs clarificationResume the work.");
    await act(async () => button(sheet(screen.container)!, "Recreate the branch")!.click());
    expect(sheet(screen.container)?.querySelector('[data-tone="danger"]')?.textContent).toBe(
      "Worktree ownership changed.",
    );
    expect(
      button(sheet(screen.container)!, "Recreate the branch")?.getAttribute("aria-pressed"),
    ).toBe("true");
    expect(button(sheet(screen.container)!, "Recreate the branch")?.disabled).toBe(false);

    await act(async () => button(sheet(screen.container)!, "Continue conversation only")!.click());
    expect(mocks.respond.mock.calls[1]?.[0].input).toMatchObject({
      requestId: checkout.runtimeRequest.id,
      answers: { "checkout-recovery": "conversation" },
    });
    expect(sheet(screen.container)).toBeNull();
  });

  it("replays an unconfirmed command with its original ID and answers and closes on resolution", async () => {
    const checkout = showCheckout();
    mocks.respond.mockRejectedValueOnce(new Error("Connection closed before confirmation."));
    using screen = mountScreen();
    screen.click("Needs clarificationResume the work.");
    await act(async () => button(sheet(screen.container)!, "Use the default branch")!.click());
    expect(sheet(screen.container)?.querySelector('[data-tone="danger"]')?.textContent).toBe(
      "Connection closed before confirmation.",
    );
    expect(button(sheet(screen.container)!, "Recreate the branch")?.disabled).toBe(true);

    const result = Promise.withResolvers<unknown>();
    mocks.respond.mockReturnValueOnce(result.promise);
    act(() => button(sheet(screen.container)!, "Retry")!.click());
    expect(mocks.respond).toHaveBeenCalledTimes(2);
    expect(mocks.respond.mock.calls[1]).toEqual(mocks.respond.mock.calls[0]);

    mocks.origin = {
      ...mocks.origin!,
      runtimeRequests: mocks.origin!.runtimeRequests!.filter(
        ({ id }) => id !== checkout.runtimeRequest.id,
      ),
    };
    screen.render();
    expect(sheet(screen.container)).toBeNull();
    expect(button(screen.container, "Needs clarificationResume the work.")).toBeUndefined();
    await act(async () => result.reject(new Error("No acknowledgment.")));
    expect(sheet(screen.container)).toBeNull();
  });

  it.each(["connection", "permission", "offer"] as const)(
    "rechecks the dispatcher %s at submit even when the sheet still displays an enabled option",
    (changed) => {
      showCheckout();
      using screen = mountScreen();
      screen.click("Needs clarificationResume the work.");
      const rendered = mocks.origin!;
      if (changed === "connection") mocks.connected = false;
      if (changed === "permission") mocks.canOperate = false;
      if (changed === "offer") {
        mocks.origin = {
          ...rendered,
          turnItems: rendered.turnItems.map((item) =>
            item.type === "user_input_request"
              ? {
                  ...item,
                  questions: item.questions.map((question) =>
                    question.id === "checkout-recovery"
                      ? { ...question, options: [checkoutOptions[0]] }
                      : question,
                  ),
                }
              : item,
          ),
        };
      }
      act(() => button(sheet(screen.container)!, "Recreate the branch")!.click());
      expect(mocks.respond).not.toHaveBeenCalled();
      expect(sheet(screen.container)?.querySelector('[data-tone="danger"]')).not.toBeNull();
    },
  );

  it("sends one complete batch of scalar and array choices after Send", async () => {
    const batch = clarificationFixture("batch", "Route both checks.", "Choose a check.", [
      { label: "Build", value: " build/key ", description: "Build the app." },
    ]);
    showRequests({
      ...batch,
      item: {
        ...batch.item,
        questions: [
          { ...batch.item.questions[0]!, required: true },
          {
            id: "platforms",
            header: "Platforms",
            question: "Which platforms?",
            multiSelect: true,
            required: true,
            allowCustomAnswer: false,
            options: [
              { label: "iOS", value: "apple", description: "Run the iOS check." },
              { label: "Android", description: "Run the Android check." },
            ],
          },
        ],
      },
    });
    using screen = mountScreen();
    screen.click("View clarification");
    expect(button(sheet(screen.container)!, "Send")?.disabled).toBe(true);
    act(() => button(sheet(screen.container)!, "Build")!.click());
    expect(button(sheet(screen.container)!, "Send")?.disabled).toBe(true);
    act(() => button(sheet(screen.container)!, "iOS")!.click());
    act(() => button(sheet(screen.container)!, "Android")!.click());
    expect(mocks.respond).not.toHaveBeenCalled();
    await act(async () => button(sheet(screen.container)!, "Send")!.click());
    expect(mocks.respond).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: {
        threadId: target.threadId,
        commandId: "fixture-id",
        requestId: batch.runtimeRequest.id,
        answers: { "batch-question": " build/key ", platforms: ["apple", "Android"] },
      },
    });
    expect(sheet(screen.container)).toBeNull();
  });

  it.each([false, true])(
    "swipes back from the dispatcher with clarification answered %s",
    (answered) => {
      showRequests(first);
      mocks.pendingInput = target;
      using screen = mountNavigationScreen();
      const composerScroll = screen.container.querySelector<HTMLElement>("[data-scroll]")!;
      composerScroll.scrollTop = 88;
      screen.click("View clarification");
      typeReply(screen.container, "The preview build.");
      const sheetScroll = sheet(screen.container)!.querySelector<HTMLElement>("[data-scroll]")!;
      sheetScroll.scrollTop = 37;
      act(() => sheetScroll.dispatchEvent(new Event("scroll")));
      act(() => button(sheet(screen.container)!, "Open dispatcher")!.click());
      expect(sheet(screen.container)).toBeNull();
      expect(screen.state().routes[1]).toMatchObject({
        name: dispatcherRoute,
        params: target,
      });

      if (answered) screen.click("Answer input");
      screen.nativeBack();
      expect(screen.state().routes).toEqual([screen.home]);
      const returned = screen.container.querySelector<HTMLElement>("[data-scroll]")!;
      if (android) expect(returned).not.toBe(composerScroll);
      else expect(returned).toBe(composerScroll);
      expect(returned.scrollTop).toBe(android ? 0 : 88);
      if (answered) {
        expect(sheet(screen.container)).toBeNull();
        expect(button(screen.container, "View clarification")).toBeUndefined();
      } else {
        if (android) {
          expect(sheet(screen.container)).toBeNull();
          screen.click("View clarification");
        }
        expect(reply(screen.container).value).toBe("The preview build.");
        expect(
          sheet(screen.container)
            ?.querySelector("[data-scroll]")
            ?.getAttribute("data-content-offset"),
        ).toBe(android ? null : "37");
      }
    },
  );

  it("saves an offline reply and shows its text after a cold start without the question", async () => {
    showRequests(first);
    {
      using screen = mountScreen();
      act(() => button(screen.container, "View clarification")!.click());
      typeReply(screen.container, "The preview build.");
      mocks.connected = false;
      mocks.canOperate = false;
      screen.render();
      expect(sheet(screen.container)?.textContent).toContain("Waiting for connection.");
      await act(async () => button(sheet(screen.container)!, "Send")!.click());
      expect(mocks.saveReply).toHaveBeenCalledOnce();
      expect(sheet(screen.container)).toBeNull();
    }
    mocks.origin = undefined;
    mocks.missingShell = true;
    using restarted = mountScreen();
    expect(restarted.container.textContent).toContain("Clarification reply saved on device");
    expect(restarted.container.textContent).toContain("The preview build.");
  });
});

describe("Manual thread override", () => {
  function choosePickerThread(screen: ReturnType<typeof mountScreen>, title: string) {
    const dialog = screen.container.querySelector<HTMLElement>('[role="dialog"]')!;
    return act(async () => {
      const row = Array.from(dialog.querySelectorAll("button")).find((item) =>
        item.textContent?.startsWith(title),
      );
      row!.click();
    });
  }

  it("escapes a failed slot subscription from setup and saves a thread on another host", async () => {
    mocks.dispatcherUnavailable = true;
    using screen = mountScreen();
    expect(screen.container.textContent).toContain("First-Party Dispatcher is unavailable on vps.");
    await act(async () => button(screen.container, "Use a thread on this phone")!.click());
    await choosePickerThread(screen, "Laptop chat");

    expect(mocks.manualOverride).toEqual({ ...routedTarget, enabledAt: expect.any(String) });
    expect(mocks.bindSlot).not.toHaveBeenCalled();
    expect(mocks.rotateSlot).not.toHaveBeenCalled();
    expect(screen.container.textContent).toContain("Manual thread override");
    expect(screen.container.textContent).toContain("laptop · Laptop chat");
  });

  it.each(["in flight", "awaiting retry"])(
    "chooses a phone-only thread while the original bind is %s",
    async (stage) => {
      const bindResult = Promise.withResolvers<AsyncResult.AsyncResult<never, Error>>();
      mocks.dispatcherSlot = readySlot;
      mocks.bindSlot.mockReturnValue(bindResult.promise);
      drafts[draftKey] = { text, attachments: [image] };
      const manualDraftKey = orchestratorDraftKey(routedTarget);
      drafts[manualDraftKey] = { text: "Laptop draft", attachments: [] };
      using screen = mountScreen();
      await act(async () =>
        button(screen.container, "Change First-Party Dispatcher, currently Dispatcher")!.click(),
      );
      const picker = screen.container.querySelector<HTMLElement>('[role="dialog"]')!;
      expect(picker.textContent).toContain("Bind thread to Primary slot");
      expect(picker.textContent).toContain("This phone only");
      await choosePickerThread(screen, "Dispatcher");
      const failBind = () =>
        act(async () =>
          bindResult.resolve(AsyncResult.failure(Cause.fail(new Error("Slot unavailable")))),
        );
      if (stage === "awaiting retry") {
        await failBind();
        expect(button(picker, "Retry dispatcher selection")).toBeDefined();
      }
      await act(async () => button(picker, "Use a thread on this phone")!.click());
      await choosePickerThread(screen, "Laptop chat");
      if (stage === "in flight") await failBind();

      expect(mocks.manualOverride).toMatchObject(routedTarget);
      expect(mocks.bindSlot).toHaveBeenCalledOnce();
      expect(mocks.rotateSlot).not.toHaveBeenCalled();
      expect(screen.editor().value).toBe("Laptop draft");
      expect(drafts[draftKey]).toEqual({ text, attachments: [image] });
    },
  );

  it("creates a plain thread and retries saving it without rotating a ready slot", async () => {
    mocks.dispatcherSlot = readySlot;
    mocks.savePreferences.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Save failed"))),
    );
    using screen = mountScreen();
    await act(async () =>
      button(screen.container, "Change First-Party Dispatcher, currently Dispatcher")!.click(),
    );
    screen.click("Use a thread on this phone");
    screen.click("Start new thread");
    await act(async () => button(screen.container, "Create thread")!.click());
    expect(mocks.manualOverride).toBeUndefined();
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith({
      environmentId: newTarget.environmentId,
      input: expect.objectContaining({ threadId: newTarget.threadId, title: "New thread" }),
    });
    await act(async () => button(screen.container, "Retry thread creation")!.click());
    expect(mocks.manualOverride).toMatchObject(newTarget);
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(mocks.bindSlot).not.toHaveBeenCalled();
    expect(mocks.rotateSlot).not.toHaveBeenCalled();
  });

  it("sends a same-slot override as a scoped request and returns to First-Party in one tap", async () => {
    mocks.dispatcherSlot = readySlot;
    mocks.syncedOrder = [target.environmentId, EnvironmentId.make("mini")];
    const failoverOrder = {
      environmentIds: mocks.syncedOrder,
      revision: 3,
      updatedAt: "2026-12-08T00:00:00.000Z",
    };
    mocks.failoverOrder = failoverOrder;
    drafts[draftKey] = { text, attachments: [] };
    using screen = mountScreen();
    expect(screen.container.textContent).toContain("0 of 1 fallbacks ready");
    await act(async () =>
      button(screen.container, "Change First-Party Dispatcher, currently Dispatcher")!.click(),
    );
    expect(mocks.flushPendingInput).toHaveBeenCalledOnce();
    screen.click("Use a thread on this phone");
    await choosePickerThread(screen, "Dispatcher");
    expect(screen.editor().value).toBe(text);
    expect(screen.container.textContent).toContain("Manual thread override");
    await act(async () => screen.sends()[0]!.click());
    expect(mocks.storeRequest.mock.lastCall?.[2]).toMatchObject({
      ...target,
      fromOrchestrator: true,
    });
    expect(mocks.storeRequest.mock.lastCall?.[2]).not.toHaveProperty("dispatcherSlotRequest");

    mocks.flushPendingInput.mockClear();
    await act(async () => button(screen.container, "Return to First-Party Dispatcher")!.click());
    expect(mocks.flushPendingInput).toHaveBeenCalledOnce();
    expect(mocks.manualOverride).toBeUndefined();
    expect(mocks.savedTarget).toEqual(target);
    expect(mocks.failoverOrder).toEqual(failoverOrder);
    expect(screen.container.textContent).toContain("First-Party Dispatcher");
    expect(screen.container.textContent).not.toContain("Manual thread override");
    await act(async () => screen.sends()[0]!.click());
    expect(mocks.storeRequest.mock.lastCall?.[2]).toHaveProperty("dispatcherSlotRequest", true);
  });
});

describe("Dispatcher failure and selection", () => {
  function currentReceiptRun() {
    dispatcherReceiptFixture(routedTarget);
    const origin = mocks.origin!;
    return { origin, run: origin.runs[0] as OrchestrationV2Run };
  }

  it("keeps a scoped heading and an intact sending status while the request leaves the outbox", () => {
    const id = MessageId.make("outbound");
    mocks.outbox = {
      [`${target.environmentId}:${target.threadId}`]: [
        {
          ...target,
          messageId: id,
          commandId: CommandId.make("outbound"),
          createdAt: "2026-12-02T09:00:00Z",
          fromOrchestrator: true,
          issuance: { state: "unissued" },
          text: orchestratorRequest("Check sample", "outbound"),
          attachments: [],
        },
      ],
    };
    mocks.dispatching = { [id]: true };
    using screen = mountScreen();
    expect(screen.container.textContent).toMatch(/#[0-9A-F]{4} · Check sampleDispatcher · Sending/);
    expect(screen.container.querySelectorAll('[aria-label="Open Dispatcher"]')).toHaveLength(1);
    mocks.outbox = {};
    screen.render();
    expect(screen.container.textContent).not.toMatch(/Dispatcher · Sending|Dispatcher sent/);
  });

  it("toasts only a newly accepted submission and never replays it after expiry or restart", async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      drafts[draftKey] = { text: "Check the build", attachments: [] };
      using screen = mountScreen();
      await act(async () => button(screen.container, "Send")!.click());
      const submitted = mocks.storeRequest.mock.calls[0]![2];
      expect(submitted).toMatchObject(target);
      const accepted = {
        ...target,
        messageId: submitted.messageId,
        routingRequestId: readOrchestratorRequest(submitted.text)!.id,
        text: "Check the build",
        attachmentNames: [],
      };
      expect(screen.container.textContent).not.toContain("Sent to Dispatcher");
      mocks.recoveries = [{ ...accepted, ...routedTarget }];
      screen.render();
      expect(screen.container.textContent).not.toContain("Sent to Dispatcher");
      mocks.recoveries = [accepted];
      screen.render();
      expect(screen.container.querySelector('[role="status"]')?.textContent).toBe(
        "Sent to Dispatcher",
      );
      expect(button(screen.container, "Dispatcher is working")).toBeUndefined();
      act(() => {
        vi.advanceTimersByTime(1_999);
      });
      expect(screen.container.querySelector('[role="status"]')?.textContent).toBe(
        "Sent to Dispatcher",
      );
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(screen.container.textContent).not.toContain("Sent to Dispatcher");
      mocks.recoveries = [{ ...accepted, terminalStatus: "completed" }];
      screen.render();
      expect(screen.container.textContent).not.toContain("Sent to Dispatcher");
      using reopened = mountScreen();
      expect(reopened.container.textContent).not.toContain("Sent to Dispatcher");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not offer to check unrelated history for a verified route", () => {
    const { origin } = currentReceiptRun();
    mocks.hasEarlierHistory = true;
    mocks.recoveries = [
      {
        ...target,
        messageId: origin.messages![0]!.id,
        routingRequestId: "routing-request",
        text: "Route a request",
        attachmentNames: [],
      },
    ];
    using screen = mountScreen();
    expect(button(screen.container, "Open Thread")).toBeDefined();
    expect(button(screen.container, "Check routing")).toBeUndefined();
    expect(mocks.loadHistory).not.toHaveBeenCalled();
  });

  it("checks missing evidence once, shows progress, and explains inconclusive and failed reads without sending", async () => {
    const { origin, run } = currentReceiptRun();
    mocks.origin = { ...origin, messages: [], turnItems: [] };
    mocks.hasEarlierHistory = true;
    mocks.recoveries = [
      {
        ...target,
        runId: run.id,
        messageId: origin.messages![0]!.id,
        routingRequestId: "routing-request",
        text: "Route a request",
        attachmentNames: [],
      },
    ];
    const pending = Promise.withResolvers<unknown>();
    mocks.loadHistory.mockReturnValueOnce(pending.promise);
    using screen = mountScreen();
    screen.click("Check routing");
    expect(screen.container.textContent).toContain("Checking routing");
    expect(mocks.loadHistory).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, throughEntryId: origin.messages![0]!.id },
    });
    await act(async () => pending.resolve(AsyncResult.success({ _tag: "loaded" })));
    expect(screen.container.textContent).toContain("No verified destination");
    mocks.loadHistory.mockRejectedValueOnce(new Error("History unavailable"));
    await act(async () => button(screen.container, "Check routing")!.click());
    expect(screen.container.textContent).toContain("Could not load the original routing history");
    mocks.loadHistory.mockResolvedValueOnce(AsyncResult.success({ _tag: "noop" }));
    await act(async () => button(screen.container, "Check routing")!.click());
    expect(screen.container.textContent).toContain("Could not load the original routing history");
    const finish = Promise.withResolvers<unknown>();
    mocks.loadHistory.mockReturnValueOnce(finish.promise);
    screen.click("Check routing");
    mocks.origin = { ...origin, runs: [{ ...run, status: "completed" }] };
    await act(async () => {
      screen.render();
      finish.resolve(AsyncResult.success({ _tag: "loaded" }));
    });
    expect(screen.container.textContent).toContain("Verified destination found");
    expect(button(screen.container, "Open Thread")).toBeDefined();
    expect(button(screen.container, "Check routing")).toBeUndefined();
    screen.click("Dismiss check");
    expect(button(screen.container, "Routing receipt")).toBeUndefined();
    expect(mocks.dispatchPrepared).not.toHaveBeenCalled();
    expect(mocks.storeRequest).not.toHaveBeenCalled();
  });

  it("shows a synced Mini with no phone connection and opens scoped pairing", async () => {
    const mini = EnvironmentId.make("mini");
    mocks.syncedOrder = [target.environmentId, mini];
    using screen = mountScreen();
    await act(async () =>
      button(screen.container, "Change First-Party Dispatcher, currently Dispatcher")!.click(),
    );
    act(() => button(screen.container, "Failover order")!.click());
    expect(screen.container.textContent).toContain("Not connected on this device");
    act(() => button(screen.container, "Connect mini")!.click());
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith("ConnectionsNew", { routeFor: mini });
  });

  it("opens an earlier Dispatcher session directly from the Dispatcher sheet", async () => {
    const previousThreadId = ThreadId.make("dispatcher-retired-1");
    mocks.dispatcherSlot = {
      slot: "primary",
      revision: 4,
      binding: {
        threadId: target.threadId,
        projectId: ProjectId.make("project"),
        threadCreatedAt: "2026-12-25T10:00:00Z",
        updatedAt: "2026-12-25T10:00:00Z",
        threadTitle: "Dispatcher",
      },
      previousThreadId,
      status: "ready",
      modelSummary: null,
      history: [
        {
          threadId: previousThreadId,
          threadCreatedAt: "2026-12-24T10:00:00Z",
          title: "Yesterday Dispatcher",
          retiredAt: "2026-12-25T09:00:00Z",
        },
      ],
    };
    using screen = mountScreen();
    await act(async () =>
      button(screen.container, "Change First-Party Dispatcher, currently Dispatcher")!.click(),
    );
    act(() => button(screen.container, "Previous sessions")!.click());
    expect(screen.container.textContent).toContain("Yesterday Dispatcher");
    act(() =>
      button(screen.container, "Open earlier Dispatcher session: Yesterday Dispatcher")!.click(),
    );
    expect(mocks.dispatch).toHaveBeenCalledWith(
      StackActions.push(dispatcherRoute, {
        environmentId: target.environmentId,
        threadId: previousThreadId,
      }),
    );
  });

  it("opens the exact retained destination from one answer without exposing its launch ID", () => {
    const destination = {
      ...routedTarget,
      threadId: ThreadId.make("mcp:launch:" + "a".repeat(64)),
    };
    mocks.recoveries = [
      {
        ...target,
        messageId: MessageId.make("saved-message"),
        routingRequestId: "saved",
        text: "Original request",
        attachmentNames: [],
        terminalStatus: "completed",
        destinations: [destination],
      },
    ];
    mocks.answers = [
      {
        ...target,
        kind: "answer",
        direct: true,
        requestId: "saved",
        title: "Saved answer",
        preview: "Saved answer",
        markdown: "Saved answer",
        answeredAt: 1,
      },
    ];
    using screen = mountNavigationScreen();
    expect(screen.container.textContent).not.toContain(destination.threadId);
    expect(screen.container.querySelectorAll('[aria-label="Open Thread"]')).toHaveLength(1);
    screen.click("Open Thread");
    expect(screen.state().routes[1]?.params).toMatchObject(destination);
  });

  it("keeps an older projected receipt reachable when a newer request is working on a fresh device", () => {
    const { origin, run } = currentReceiptRun();
    const newer = ownerMessage(2, orchestratorRequest("Newer request", "newer"));
    const newerRun = { ...run, id: RunId.make("newer-run"), userMessageId: newer.id };
    mocks.origin = {
      ...origin,
      messages: [...origin.messages!, { ...newer, runId: newerRun.id }],
      runs: [{ ...run, status: "completed" }, newerRun],
    };
    mocks.answers = [
      {
        ...target,
        kind: "answer",
        direct: true,
        requestId: "routing-request",
        title: "Earlier answer",
        preview: "Earlier answer",
        markdown: "Earlier answer",
        answeredAt: 1,
      },
    ];
    using screen = mountScreen();
    expect(button(screen.container, "Dispatcher is working")).toBeDefined();
    expect(button(screen.container, "Routing receipt")).toBeUndefined();
    screen.click("Routing receipts");
    expect(button(screen.container, "Routing receipt")?.textContent).toContain("Route a request");
    screen.click("Hide receipts");
    expect(button(screen.container, "Routing receipt")).toBeUndefined();
    expect(screen.container.textContent).toContain("Earlier answer");
  });

  it("keeps out-of-order answers paired with their own scoped receipts on demand", async () => {
    const { origin, run } = currentReceiptRun();
    const requestId = "same-id";
    const secondId = "sent-second";
    const pendingId = "still-working";
    const sameTitle = "Check the preview";
    const original = (detail: string) => `${sameTitle}\n\n${detail}`;
    const entries = [
      { ...target, requestId, detail: "First request on VPS" },
      { ...target, requestId: secondId, detail: "Second request on VPS" },
      { ...target, requestId: pendingId, detail: "Unanswered request" },
      {
        environmentId: routedTarget.environmentId,
        threadId: target.threadId,
        requestId,
        detail: "Identical ID on a different environment",
      },
      {
        ...target,
        threadId: routedTarget.threadId,
        requestId,
        detail: "Identical ID on a different thread",
      },
    ];
    const messages = entries
      .slice(0, 3)
      .map(({ requestId, detail }, index) =>
        ownerMessage(index + 1, orchestratorRequest(original(detail), requestId)),
      );
    const runs = messages.map((message, index) => ({
      ...run,
      id: RunId.make(`paired-run-${index}`),
      userMessageId: message.id,
      status: index === 2 ? ("running" as const) : ("completed" as const),
    }));
    mocks.origin = {
      ...origin,
      messages: messages.map((message, index) => ({ ...message, runId: runs[index]!.id })),
      runs,
      turnItems: [],
      runtimeRequests: [],
    };
    mocks.recoveries = entries.map(({ requestId, detail, ...scope }, index) => ({
      ...scope,
      messageId: messages[index]?.id ?? MessageId.make(`other-message-${index}`),
      routingRequestId: requestId,
      text: original(detail),
      attachmentNames: [],
      ...(index === 2
        ? {}
        : { terminalStatus: "completed" as const, destinations: [routedTarget] }),
    }));
    const makeAnswer = (requestId: string, title: string, answeredAt: number) =>
      ({
        ...target,
        kind: "answer",
        direct: true,
        requestId,
        title,
        preview: title,
        markdown: title,
        answeredAt,
      }) satisfies AnswerNotice;
    const laterRequestAnswer = makeAnswer(secondId, "Answer for the second request", 1);
    const earlierRequestAnswer = makeAnswer(requestId, "Answer for the first request", 2);
    using screen = mountScreen();
    expect(screen.container.textContent).not.toContain("Dispatcher sent");
    expect(button(screen.container, "Routing receipt")).toBeUndefined();
    screen.click("Routing receipts");
    const rows = () => [
      ...screen.container.querySelectorAll<HTMLButtonElement>(
        '[aria-label="Open the full answer"], [aria-label="Routing receipt"], [aria-label="Dispatcher is working"]',
      ),
    ];
    const expectPaired = async (answer: AnswerNotice, detail: string) => {
      const visible = rows();
      const index = visible.findIndex((row) => row.textContent?.includes(answer.title));
      expect(index).toBeGreaterThanOrEqual(0);
      const dispatcher = visible[index + 1]!;
      expect(dispatcher.getAttribute("aria-label")).toBe("Routing receipt");
      expect(dispatcher.firstElementChild?.firstElementChild?.textContent).toBe(
        visible[index]?.firstElementChild?.textContent,
      );
      await act(async () => dispatcher.click());
      expect(screen.container.querySelector('[role="dialog"]')?.textContent).toContain(
        original(detail),
      );
      screen.click("Close");
    };

    expect(
      rows().filter((row) => row.getAttribute("aria-label") === "Routing receipt"),
    ).toHaveLength(4);
    expect(button(screen.container, "Dispatcher is working")).toBeDefined();
    mocks.answers = [laterRequestAnswer];
    screen.render();
    await expectPaired(laterRequestAnswer, "Second request on VPS");

    mocks.answers = [earlierRequestAnswer, laterRequestAnswer];
    screen.render();
    await expectPaired(earlierRequestAnswer, "First request on VPS");
    await expectPaired(laterRequestAnswer, "Second request on VPS");
    expect(
      rows().filter((row) => row.getAttribute("aria-label") === "Routing receipt"),
    ).toHaveLength(4);
    expect(button(screen.container, "Dispatcher is working")).toBeDefined();
    screen.click("Hide receipts");
    expect(rows()).toHaveLength(3);
    expect(screen.container.textContent).not.toContain("Dispatcher answer");
  });

  it("closes an expanded receipt with its answer, including after replay, without hiding other hosts", () => {
    const { origin, run } = currentReceiptRun();
    const answer = {
      ...target,
      kind: "answer",
      direct: true,
      requestId: "routing-request",
      title: "The route is ready",
      preview: "The route is ready",
      markdown: "The route is ready",
      answeredAt: 1,
    } satisfies AnswerNotice;
    const record = {
      ...target,
      messageId: origin.messages![0]!.id,
      routingRequestId: answer.requestId,
      text: "Route a request",
      attachmentNames: [],
      terminalStatus: "completed",
      destinations: [routedTarget],
    } satisfies DispatcherRecovery;
    mocks.answers = [answer];
    mocks.origin = { ...origin, runs: [{ ...run, status: "completed" }] };
    mocks.recoveries = [record, { ...record, ...routedTarget, text: "Different host" }];
    using screen = mountScreen();
    screen.click("Routing receipts");
    expect(screen.container.querySelectorAll('[aria-label="Routing receipt"]')).toHaveLength(2);
    screen.click("Dismiss answer");
    expect(mocks.dismissAnswer).toHaveBeenCalledExactlyOnceWith(answer);
    mocks.dismissedAnswers = dismissAnswerNotice(mocks.answers, answer, 2);
    mocks.answers = [];
    screen.render();
    expect(screen.container.querySelectorAll('[aria-label="Routing receipt"]')).toHaveLength(1);
    expect(screen.container.textContent).toContain("Different host");
    expect(screen.container.textContent).not.toContain(record.text);
    mocks.recoveries = [];
    using reopened = mountScreen();
    expect(button(reopened.container, "Routing receipts")).toBeUndefined();
    mocks.origin = origin;
    reopened.render();
    expect(button(reopened.container, "Dispatcher is working")).toBeUndefined();
  });

  it("clears an observed local working tile after normal completion and after relaunch", async () => {
    const { origin, run } = currentReceiptRun();
    const message = origin.messages![0]!;
    const request = readOrchestratorRequest(message.text)!;
    mocks.recoveries = [
      {
        ...target,
        messageId: message.id,
        routingRequestId: request.id,
        text: request.text,
        attachmentNames: [],
      },
    ];
    mocks.origin = {
      ...origin,
      runs: [{ ...run, status: "running" }],
      turnItems: [],
      runtimeRequests: [],
    };
    {
      using screen = mountScreen();
      expect(
        screen.container.querySelectorAll('[aria-label="Dispatcher is working"]'),
      ).toHaveLength(1);
      await act(async () => {
        mocks.origin = { ...mocks.origin!, runs: [{ ...run, status: "completed" }] };
        screen.render();
      });
      expect(screen.container.textContent).not.toMatch(/Dispatcher (?:is working|finished|sent)/);
    }
    expect(mocks.recoveries[0]?.terminalStatus).toBe("completed");
    mocks.origin = undefined;
    using reopened = mountScreen();
    expect(reopened.container.textContent).not.toMatch(/Dispatcher (?:is working|finished|sent)/);
  });

  it("follows a same-dispatcher retry when the composer still selects the original message", async () => {
    const { origin, run } = currentReceiptRun();
    mocks.origin = undefined;
    drafts[draftKey] = { text: "Owner text from the original attempt", attachments: [] };
    using screen = mountScreen();
    await act(async () => button(screen.container, "Send")!.click());
    const submitted = mocks.storeRequest.mock.calls[0]![2];
    const request = readOrchestratorRequest(submitted.text)!;
    const first = {
      ...target,
      messageId: submitted.messageId,
      routingRequestId: request.id,
      text: request.text,
      attachmentNames: [],
    };
    const retry = { ...first, messageId: MessageId.make("retry-message") };
    const retryRun = { ...run, userMessageId: retry.messageId, status: "completed" } as const;
    const oldRun = {
      ...run,
      id: RunId.make("original-run"),
      userMessageId: first.messageId,
      status: "failed",
    } as const;
    const routing = origin.turnItems[0]!;
    mocks.recoveries = [{ ...first, text: "", dismissed: true }, retry];
    mocks.origin = {
      ...origin,
      messages: [
        { ...ownerMessage(1, submitted.text), id: first.messageId, runId: oldRun.id },
        { ...ownerMessage(2, submitted.text), id: retry.messageId, runId: retryRun.id },
      ],
      runs: [oldRun, retryRun],
      runtimeRequests: [],
      turnItems: [
        {
          ...routing,
          input: { ...routedTarget, clientRequestId: `${request.id}:send` },
        } as OrchestrationV2TurnItem,
      ],
    };
    await act(async () => screen.render());
    expect(screen.container.textContent).not.toMatch(/Dispatcher (?:failed|finished|sent)/);
    screen.click("Routing receipts");
    expect(screen.container.querySelectorAll('[aria-label="Routing receipt"]')).toHaveLength(1);
    screen.click("Hide receipts");
    await act(async () => screen.render());
    expect(button(screen.container, "Routing receipt")).toBeUndefined();
    expect(mocks.recoveries[1]?.destinations).toEqual([routedTarget]);
  });

  it("deduplicates the same scoped failure across projection, accepted recovery and receipt", () => {
    const { origin, run } = currentReceiptRun();
    const message = origin.messages![0]!;
    const request = readOrchestratorRequest(message.text)!;
    mocks.recoveries = [
      {
        ...target,
        messageId: message.id,
        routingRequestId: request.id,
        text: request.text,
        attachmentNames: [],
      },
    ];
    mocks.origin = { ...origin, runs: [{ ...run, status: "failed" }], runtimeRequests: [] };
    mocks.dispatcherSlot = { ...readySlot, status: "needs_reset", issueReason: "run_failed" };
    using screen = mountScreen();
    expect(button(screen.container, "Dispatcher failure")).toBeUndefined();
    expect(screen.container.querySelectorAll('[aria-label="Dispatcher failed"]')).toHaveLength(1);
    expect(screen.container.textContent).not.toContain("Dispatcher turn failed");
    screen.click("Simulate full left swipe: Dismiss failure notification");
    screen.render();
    expect(button(screen.container, "Dispatcher failed")).toBeUndefined();
    mocks.recoveries = [];
    screen.render();
    expect(screen.container.textContent).not.toMatch(/Dispatcher (turn )?failed/);
    mocks.dispatcherSlot = readySlot;
    screen.render();
    expect(button(screen.container, "Dispatcher failed")).toBeUndefined();
  });

  it("starts a fresh pinned request on the fallback only after confirming a typed blocked receipt", async () => {
    const { origin, run } = currentReceiptRun();
    const preflight = {
      ...origin.turnItems![0]!,
      toolName: "t3-code.t3_thread_read",
      input: routedTarget,
      output: compactT3McpToolOutput("t3_thread_read", {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              _tag: "OrchestratorMcpFailure",
              code: "orchestration_error",
              deliveryDisposition: "destination_unreachable",
              message: "Laptop is unreachable",
            }),
          },
        ],
      }),
    } as OrchestrationV2TurnItem;
    mocks.origin = { ...origin, runs: [{ ...run, status: "completed" }], turnItems: [preflight] };
    mocks.dispatcherSlot = readySlot;
    using screen = mountScreen();
    expect(screen.container.textContent).not.toContain("Dispatcher finished");
    expect(screen.container.textContent).toContain("Target host unreachable. Held before send.");
    expect(screen.container.textContent).not.toContain("Destination unconfirmed");
    expect(button(screen.container, "Open Thread")).toBeUndefined();
    expect(button(screen.container, "Start on vps instead")).toBeDefined();

    // Without the transport disposition, a generic failed preflight proves no outage.
    mocks.origin = {
      ...mocks.origin,
      turnItems: [{ ...preflight, output: { isError: true } } as OrchestrationV2TurnItem],
    };
    screen.render();
    expect(screen.container.textContent).not.toContain("Dispatcher routing blocked");
    expect(screen.container.textContent).not.toContain("Held before send");
    expect(button(screen.container, "Start on vps instead")).toBeUndefined();
    mocks.origin = { ...mocks.origin, turnItems: [preflight] };
    screen.render();
    screen.click("Start on vps instead");
    expect(fallbackAction.enqueue).not.toHaveBeenCalled();
    await act(async () => fallbackAction.confirm.mock.calls[0]![0].onConfirm());
    expect(fallbackAction.enqueue).toHaveBeenCalledOnce();
    const [fresh] = fallbackAction.enqueue.mock.calls[0]!;
    expect(fresh).toMatchObject({
      ...target,
      fromOrchestrator: true,
      attachments: [],
      commandId: "fixture-id",
    });
    expect(fresh.dispatcherSlotRequest).toBeUndefined();
    expect(readOrchestratorRequest(fresh.text)?.text).toContain(JSON.stringify(routedTarget));
    expect(readOrchestratorRequest(fresh.text)?.text).toContain("routing-message");
    expect(readOrchestratorRequest(fresh.text)?.text).toContain("Route a request");
  });

  it("reads the dispatch reply after flushing the editor and restores the reader after a thread visit", async () => {
    const { origin, run } = currentReceiptRun();
    const markdown = "## Dispatched\n\n[Research](t3-thread://v2/laptop/routed) has the request.";
    mocks.origin = {
      ...origin,
      runs: [{ ...run, status: "completed" }],
      messages: [
        ...origin.messages!,
        {
          id: MessageId.make("dispatch-reply"),
          runId: run.id,
          threadId: run.threadId,
          role: "assistant",
          creationSource: "provider",
          text: markdown,
        },
      ],
    };
    mocks.linkedReader = true;
    using screen = mountNavigationScreen();
    const dialog = () => screen.container.querySelector('[role="dialog"]');
    expect(button(screen.container, "Dispatcher sent")).toBeUndefined();
    screen.click("Routing receipts");
    expect(button(screen.container, "Routing receipt")?.textContent).toContain("Route a request");
    expect(dialog()).toBeNull();

    let finishFlush = () => {};
    mocks.flushPendingInput.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finishFlush = () => resolve(true);
        }),
    );
    screen.click("Routing receipt");
    expect(mocks.flushPendingInput).toHaveBeenCalled();
    expect(dialog()).toBeNull();
    mocks.dismiss.mockClear();
    await act(async () => finishFlush());
    expect(mocks.dismiss).toHaveBeenCalled();
    expect(dialog()?.textContent).toContain("Route a request");
    expect(dialog()?.querySelector("pre")?.textContent).toContain("Request ID routing");
    expect(dialog()?.querySelector("pre")?.textContent).toContain("Verified routing");
    expect(dialog()?.querySelector("pre")?.textContent).toContain(markdown);
    const scroll = dialog()!.querySelector<HTMLElement>("[data-scroll]")!;
    scroll.scrollTop = 82;
    act(() => scroll.dispatchEvent(new Event("scroll")));
    screen.click("Research");
    expect(dialog()).toBeNull();
    expect(screen.state().routes[1]?.params).toMatchObject({
      ...routedTarget,
      viaEnvironmentId: target.environmentId,
    });
    screen.nativeBack();
    if (android) {
      expect(dialog()).toBeNull();
      screen.click("Routing receipts");
      await act(async () => button(screen.container, "Routing receipt")!.click());
    }
    expect(dialog()?.querySelector("pre")?.textContent).toContain(markdown);
    expect(dialog()?.querySelector("[data-scroll]")?.getAttribute("data-content-offset")).toBe(
      android ? null : "82",
    );
    screen.click("Close");
    expect(dialog()).toBeNull();
    expect(screen.container.textContent).not.toContain("Request ID routing-request");
  });

  it.each([
    ["cancelled", true, "Cancelled before start"],
    ["cancelled", false, "Dispatcher cancelled"],
    ["interrupted", false, "Dispatcher interrupted"],
    ["rolled_back", false, "Dispatcher rolled back"],
  ] as const)("shows the exact %s outcome (before start: %s)", (status, beforeStart, title) => {
    const { origin, run } = currentReceiptRun();
    mocks.origin = {
      ...origin,
      runtimeRequests: [],
      runs: [{ ...run, status, startedAt: beforeStart ? null : run.startedAt }],
    };
    using screen = mountScreen();
    expect(screen.container.textContent).toContain(title);
    expect(screen.container.textContent).not.toContain("Dispatcher sent");
    expect(button(screen.container, "Open Dispatcher")).toBeDefined();
  });

  it.each([false, true])(
    "shows a steered run failure in error color with its own evidence (reason: %s)",
    async (reasonAvailable) => {
      const { origin, run } = currentReceiptRun();
      const originalMessage = origin.messages![0]!;
      const failed = {
        ...run,
        userMessageId: MessageId.make("active-message"),
        status: "failed",
      } as const;
      const superseded = {
        ...run,
        id: RunId.make("superseded"),
        ordinal: 2,
        status: "cancelled",
        startedAt: null,
      } as const;
      const [routing] = origin.turnItems;
      if (!routing) throw new Error("Missing routing evidence fixture");
      const errorItem = {
        id: TurnItemId.make("provider-failure"),
        threadId: run.threadId,
        runId: run.id,
        nodeId: run.rootNodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 3,
        startedAt: run.startedAt,
        completedAt: run.startedAt,
        updatedAt: run.requestedAt,
        title: null,
        type: "error",
        status: "failed",
        failure: {
          class: "unknown",
          code: null,
          message: "Provider connection closed.",
          retryable: false,
        },
      } as const satisfies OrchestrationV2TurnItem;
      mocks.origin = {
        ...origin,
        messages: [{ ...originalMessage, runId: failed.id }],
        runs: [failed, superseded],
        runtimeRequests: [],
        turnItems: [
          routing,
          {
            ...errorItem,
            id: TurnItemId.make("wrong-error"),
            runId: superseded.id,
            failure: { ...errorItem.failure, message: "Unrelated queued error" },
          },
          ...(reasonAvailable ? [errorItem] : []),
        ],
      };
      using screen = mountScreen();
      const danger = Array.from(screen.container.querySelectorAll(".text-danger-foreground")).map(
        (node) => node.textContent,
      );
      expect(danger).toEqual([
        "Dispatcher failed",
        reasonAvailable ? "Provider connection closed." : "Failure details unavailable.",
      ]);
      expect(screen.container.textContent).not.toContain("Dispatcher sent");
      expect(screen.container.textContent).not.toContain("Unrelated queued error");
      expect(button(screen.container, "Open Thread")).toBeDefined();
      await act(async () => button(screen.container, "Dispatcher failed")!.click());
      expect(screen.container.querySelector('[role="dialog"]')?.textContent).toContain(
        "Request ID routing",
      );
      expect(screen.container.querySelector('[role="dialog"]')?.textContent).not.toContain(
        "Unrelated queued error",
      );
    },
  );

  it("recovers a Jarvis failure on the bound slot with no local outbox record", () => {
    const { origin, run } = currentReceiptRun();
    mocks.origin = {
      ...origin,
      messages: [
        {
          ...ownerMessage(
            1,
            "**T3M** · From unavailable · Sent: 12/07 00:27:00\n\nRoute my voice request",
          ),
          id: run.userMessageId,
          runId: run.id,
          creationSource: "mcp",
          createdBy: "agent",
        },
      ],
      runtimeRequests: [],
      runs: [{ ...run, status: "failed", completedAt: run.requestedAt }],
    };
    mocks.dispatcherSlot = {
      slot: "primary",
      revision: 2,
      binding: {
        threadId: target.threadId,
        projectId: thread.projectId,
        threadCreatedAt: thread.createdAt,
        updatedAt: thread.updatedAt,
      },
      status: "needs_reset",
      issueReason: "run_failed",
      previousThreadId: null,
      modelSummary: null,
    };
    using screen = mountScreen();
    expect(screen.container.textContent).toContain("Dispatcher turn failed · Voice / Jarvis");
    expect(screen.container.textContent).toContain("Route my voice request");
    expect(button(screen.container, "Open Thread")).toBeDefined();
    expect(button(screen.container, "Rotate Dispatcher")).toBeDefined();
    expect(button(screen.container, "Retry prompt")).toBeUndefined();
    screen.click("Switch model / provider");
    expect(mocks.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          name: "ThreadSettingsSheet",
          params: expect.objectContaining(target),
        }),
      }),
    );
    screen.click("Dismiss failure notification");
    screen.render();
    expect(screen.container.textContent).not.toContain("Dispatcher turn failed");
    expect(mocks.dispatchPrepared).not.toHaveBeenCalled();
  });

  const originalFailure = {
    ...target,
    messageId: MessageId.make("failed-mobile-request"),
    routingRequestId: "original-request",
    text: "Route this original request",
    attachmentNames: ["image.png"],
    failure: { message: "The provider could not start" },
  } satisfies DispatcherRecovery;

  it.each([
    "Dismiss failure notification",
    "Simulate full left swipe: Dismiss failure notification",
  ])(
    "dismisses the entire failure card via %s and keeps the recovery data",
    async (dismissLabel) => {
      mocks.blocked = true;
      mocks.recoveries = [originalFailure];
      using screen = mountScreen();
      screen.click("Simulate partial left swipe: Dismiss failure notification");
      screen.click("Simulate cancelled left swipe: Dismiss failure notification");
      const scroll = screen.container.querySelector<HTMLElement>("[data-scroll]")!;
      act(() => scroll.dispatchEvent(new Event("scroll")));
      screen.click("Simulate full left swipe: Dismiss failure notification");
      expect(button(screen.container, "Dispatcher failed")).toBeDefined();
      mocks.statusSwipeEnabled = true;
      await act(async () => button(screen.container, "Dispatcher failed")!.click());
      const dialog = screen.container.querySelector('[role="dialog"]');
      expect(dialog?.querySelector("pre")?.textContent).toContain(originalFailure.failure.message);
      expect(dialog?.textContent).toContain("image\\.png");
      expect(dialog?.querySelector('[aria-label="Change provider/model"]')).not.toBeNull();
      screen.click("Close");
      screen.click(dismissLabel);
      screen.render();
      expect(button(screen.container, "Dispatcher failure")).toBeUndefined();
      expect(button(screen.container, "Dispatcher failed")).toBeUndefined();
      expect(button(screen.container, "Change dispatcher")).toBeUndefined();
      expect(button(screen.container, "Change provider/model")).toBeUndefined();
      expect(screen.container.textContent).not.toContain(originalFailure.failure.message);
      expectSelectedTab(screen.container, "Composer");
      expect(mocks.recoveries).toEqual([originalFailure]);
      expect(mocks.dispatchPrepared).not.toHaveBeenCalled();
      using reopened = mountScreen();
      expect(button(reopened.container, "Dispatcher failed")).toBeUndefined();
      mocks.recoveries = [
        originalFailure,
        { ...originalFailure, messageId: MessageId.make("retry") },
      ];
      reopened.render();
      expect(button(reopened.container, "Dispatcher failed")).toBeDefined();
    },
  );
  it("keeps both recovery actions available for a dispatcher that cannot send", async () => {
    mocks.blocked = true;
    mocks.recoveries = [originalFailure];
    using screen = mountScreen();
    expect(screen.container.textContent).toContain("Dispatcher failed");
    expect(screen.container.textContent).toContain(originalFailure.text);
    expect(
      Array.from(screen.container.querySelectorAll(".text-danger-foreground")).map(
        (node) => node.textContent,
      ),
    ).toContain(originalFailure.failure.message);
    expect(screen.container.textContent).not.toContain("Delivery unconfirmed");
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
    await act(async () => button(screen.container, "Change dispatcher")!.click());
    expect(button(screen.container, "Start new Dispatcher thread")).toBeDefined();
    act(() => button(screen.container, "Close")!.click());
    expect(screen.container.textContent).toContain("Dispatcher failed");
    expect(mocks.recoveries).toEqual([originalFailure]);
  });

  it.each([
    { held: true, original: "full", established: false, expected: "full" },
    { held: false, original: "full", established: true, expected: "full" },
    { held: false, original: "short", established: true, expected: "short" },
    { held: false, original: "short", established: false, expected: "full" },
  ] as const)(
    "recovers a $original reply with held=$held and established=$established",
    async ({ held, original, established, expected }) => {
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
      const binding = {
        ...target,
        requestId: "answered-request",
        originTitle: "Previous answer",
        excerpt: "Answer excerpt",
      };
      // Older records may contain nested text and rely on the observed message for reply metadata.
      const originalEnvelope = orchestratorRequest(
        orchestratorRequest(recovered.text, "inner-id"),
        recovered.routingRequestId,
        binding,
        original,
      );
      const failedMessage = {
        ...ownerMessage(2, originalEnvelope),
        id: recovered.messageId,
        runId,
      };
      mocks.origin = {
        messages: [
          ...(established
            ? [ownerMessage(1, orchestratorRequest("Earlier", "establishment"))]
            : []),
          failedMessage,
        ],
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
            text: orchestratorRequest(
              recovered.text,
              recovered.routingRequestId,
              binding,
              expected,
            ),
          }),
        }),
      });
      expect(mocks.dispatchPrepared).toHaveBeenCalledExactlyOnceWith({
        environmentId: target.environmentId,
        input: prepared,
      });
      expect(mocks.recoveries).toMatchObject([
        { ...target, messageId: recovered.messageId, dismissed: true, text: "" },
        {
          ...target,
          messageId: "fixture-id",
          text: recovered.text,
          preamble: expected,
          answerReply: binding,
        },
      ]);
      expect(mocks.recoveries[1]?.failure).toBeUndefined();
    },
  );

  describe("sending a started request again", () => {
    const sendAgainId = "dispatcher-retry:started-run";
    const runId = RunId.make("started-run");
    const nodeId = NodeId.make("started-root");
    const now = DateTime.makeUnsafe("2026-12-02T09:00:00Z");
    const slot = {
      slot: "primary",
      revision: 2,
      binding: {
        threadId: target.threadId,
        projectId: thread.projectId,
        threadCreatedAt: thread.createdAt,
        updatedAt: thread.updatedAt,
      },
      status: "needs_reset",
      issueReason: "run_failed",
      previousThreadId: null,
      modelSummary: null,
    } satisfies DispatcherSlotState;
    const envelope = orchestratorRequest(
      originalFailure.text,
      originalFailure.routingRequestId,
      undefined,
      "short",
    );
    const item = {
      threadId: target.threadId,
      runId,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    };
    const startedRun = {
      id: runId,
      threadId: target.threadId,
      userMessageId: originalFailure.messageId,
      ordinal: 1,
      rootNodeId: nodeId,
      status: "failed",
      providerInstanceId: thread.providerInstanceId,
      modelSelection: thread.modelSelection,
      providerThreadId: null,
      activeAttemptId: null,
      requestedAt: now,
      startedAt: now,
      completedAt: now,
      checkpointId: null,
      contextHandoffId: null,
    } satisfies OrchestrationV2Run;

    function failAfterStart(routed = false) {
      mocks.dispatcherSlot = slot;
      mocks.origin = {
        messages: [{ ...ownerMessage(1, envelope), id: originalFailure.messageId, runId }],
        runtimeRequests: [],
        runs: [startedRun],
        turnItems: [
          {
            ...item,
            id: TurnItemId.make("sign-in-expired"),
            type: "error",
            status: "failed",
            failure: {
              code: null,
              class: "permission_error",
              message: "Claude could not authenticate.",
              retryable: false,
            },
          },
          ...(routed
            ? [
                {
                  ...item,
                  id: TurnItemId.make("routed"),
                  ordinal: 2,
                  type: "dynamic_tool" as const,
                  status: "failed" as const,
                  toolName: "t3-code.t3_thread_send",
                  input: {},
                },
              ]
            : []),
        ],
      };
    }

    it.each([true, false])(
      "sends once under the fixed identity and keeps the failed receipt (on this phone: %s)",
      async (local) => {
        failAfterStart();
        if (local) mocks.recoveries = [{ ...originalFailure, runId, attachmentNames: [] }];
        const prepared = { fixture: "prepared-turn" };
        mocks.prepare.mockResolvedValue(AsyncResult.success(prepared));
        mocks.dispatchPrepared.mockResolvedValue(AsyncResult.success(undefined));
        using screen = mountScreen();
        expect(screen.container.textContent).toContain("The first attempt reached the agent");
        expect(button(screen.container, "Retry")).toBeUndefined();
        expect(button(screen.container, "Retry prompt")).toBeUndefined();
        expect(mocks.prepare).not.toHaveBeenCalled();

        const send = button(screen.container, "Send again")!;
        await act(async () => {
          send.click();
          send.click();
        });
        expect(mocks.prepare).toHaveBeenCalledExactlyOnceWith({
          environmentId: target.environmentId,
          input: expect.objectContaining({
            threadId: target.threadId,
            commandId: sendAgainId,
            message: expect.objectContaining({ messageId: sendAgainId, text: envelope }),
          }),
        });
        expect(mocks.dispatchPrepared).toHaveBeenCalledExactlyOnceWith({
          environmentId: target.environmentId,
          input: prepared,
        });
        screen.render();
        expect(screen.container.textContent).toContain("Claude could not authenticate.");
        expect(screen.container.textContent).toContain("Sent again.");
        if (!local) return;
        expect(button(screen.container, "Send again")).toBeUndefined();
        expect(mocks.recoveries).toMatchObject([
          { messageId: originalFailure.messageId, sentAgain: true, text: originalFailure.text },
          { messageId: sendAgainId, text: originalFailure.text },
        ]);
        expect(mocks.recoveries[0]?.dismissed).toBeUndefined();
        expect(mocks.recoveries[0]?.retry).toBeUndefined();
      },
    );

    it.each([true, false])(
      "never offers it once a routing call was made (on this phone: %s)",
      (local) => {
        failAfterStart(true);
        if (local) mocks.recoveries = [{ ...originalFailure, runId, attachmentNames: [] }];
        using screen = mountScreen();
        expect(screen.container.textContent).toContain("Claude could not authenticate.");
        expect(button(screen.container, "Send again")).toBeUndefined();
      },
    );

    it.each([false, true])(
      "offers it on a replaced Dispatcher unless the server moved the request (moved: %s)",
      (moved) => {
        failAfterStart();
        mocks.recoveries = [{ ...originalFailure, runId, attachmentNames: [] }];
        const threadId = ThreadId.make("replacement-dispatcher");
        const { issueReason: _issueReason, ...settled } = slot;
        mocks.dispatcherSlot = {
          ...settled,
          revision: 3,
          status: "ready",
          binding: { ...slot.binding, threadId },
          previousThreadId: target.threadId,
          ...(moved
            ? {
                recoveredRequests: [
                  {
                    fromThreadId: target.threadId,
                    fromMessageId: originalFailure.messageId,
                    threadId,
                    messageId: MessageId.make("dispatcher-recovered:started-run"),
                  },
                ],
              }
            : {}),
        };
        using screen = mountScreen();
        expect(screen.container.textContent).toContain("Claude could not authenticate.");
        expect(button(screen.container, "Send again") !== undefined).toBe(!moved);
      },
    );

    it("holds an attempt whose delivery is unknown instead of offering a third", async () => {
      failAfterStart();
      mocks.recoveries = [{ ...originalFailure, runId, attachmentNames: [] }];
      mocks.prepare.mockResolvedValue(AsyncResult.success({ fixture: "prepared-turn" }));
      mocks.dispatchPrepared.mockRejectedValue(new Error("socket closed"));
      using screen = mountScreen();
      await act(async () => button(screen.container, "Send again")!.click());
      screen.render();
      expect(button(screen.container, "Send again")).toBeUndefined();
      expect(screen.container.textContent).toContain("Retry delivery is unconfirmed.");
      expect(mocks.recoveries).toMatchObject([{ retry: { messageId: sendAgainId } }]);
    });
  });

  it("keeps the existing dispatcher and retries selection of the confirmed new thread", async () => {
    mocks.recoveries = [originalFailure];
    mocks.savePreferences.mockResolvedValueOnce({ _tag: "Failure" });
    using screen = mountScreen();
    await act(async () => button(screen.container, "Change dispatcher")!.click());
    act(() => button(screen.container, "Start new Dispatcher thread")!.click());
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
    await act(async () => button(screen.container, "Change dispatcher")!.click());
    act(() => button(screen.container, "Start new Dispatcher thread")!.click());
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
    expect(button(screen.container, "Open the full answer")).toBeDefined();
    expect(screen.container.textContent).toContain("Dispatcher failed");
    expect(screen.container.textContent).toContain("Send failed · Draft recovered");
    expect(screen.container.textContent).toContain("Delivery unconfirmed");
    expect(screen.container.textContent).toContain("Unsure if delivered");
  });

  it("copies the whole message from a failed request and leaves the card and draft alone", async () => {
    const text = "Check the preview build.\n\n  Keep this indentation.\nAnd the last line.";
    const record = { ...originalFailure, text };
    mocks.recoveries = [record];
    const draft = { text: "A separate draft", attachments: [] };
    drafts[draftKey] = draft;
    using screen = mountScreen();
    const status = () => screen.container.querySelector('[role="status"]')?.textContent;

    await act(async () => button(screen.container, "Copy message")!.click());
    expect(mocks.copyText).toHaveBeenCalledExactlyOnceWith(text, { target: "message" });
    expect(status()).toBe("Copied");
    expect(button(screen.container, "Dispatcher failed")).toBeDefined();
    expect(mocks.recoveries).toEqual([record]);
    expect(drafts[draftKey]).toBe(draft);
    expect(mocks.dispatchPrepared).not.toHaveBeenCalled();

    mocks.copyText.mockResolvedValueOnce(false);
    await act(async () => button(screen.container, "Copy message")!.click());
    expect(status()).toBe("Could not copy");
  });

  it("offers Copy message for undelivered requests but not for sending or needs-input ones", async () => {
    const queued = {
      ...target,
      messageId: MessageId.make("maybe-delivered"),
      commandId: CommandId.make("maybe-delivered"),
      createdAt: "2026-12-02T09:00:00Z",
      fromOrchestrator: true,
      text: orchestratorRequest("Maybe delivered", "maybe-delivered"),
      attachments: [],
    } satisfies QueuedThreadMessage;
    const outboxKey = `${target.environmentId}:${target.threadId}`;
    mocks.outbox = { [outboxKey]: [queued] };
    using screen = mountScreen();
    expect(screen.container.textContent).toContain("Delivery unconfirmed");
    await act(async () => button(screen.container, "Copy message")!.click());
    expect(mocks.copyText).toHaveBeenLastCalledWith("Maybe delivered", { target: "message" });

    mocks.outbox = { [outboxKey]: [{ ...queued, issuance: { state: "unissued" } }] };
    mocks.dispatching = { [queued.messageId]: true };
    screen.render();
    expect(button(screen.container, "Copy message")).toBeUndefined();

    mocks.outbox = {};
    drafts[draftKey] = {
      text: "Rejected send",
      attachments: [],
      orchestratorFailure: {
        text: "Rejected send",
        messageId: MessageId.make("rejected"),
        reason: "Delivery was rejected",
      },
    };
    screen.render();
    await act(async () => button(screen.container, "Copy message")!.click());
    expect(mocks.copyText).toHaveBeenLastCalledWith("Rejected send", { target: "message" });

    delete drafts[draftKey];
    dispatcherReceiptFixture(target);
    screen.render();
    expect(button(screen.container, "Dispatcher needs your input")).toBeDefined();
    expect(button(screen.container, "Copy message")).toBeUndefined();
  });

  it("preserves selection on unconfirmed creation and retries the same identity", async () => {
    mocks.recoveries = [originalFailure];
    mocks.create.mockResolvedValueOnce({ _tag: "Failure" });
    using screen = mountScreen();
    await act(async () => button(screen.container, "Change dispatcher")!.click());
    act(() => button(screen.container, "Start new Dispatcher thread")!.click());
    await act(async () => button(screen.container, "Create dispatcher")!.click());
    expect(mocks.savedTarget).toEqual(target);
    expect(mocks.savePreferences).not.toHaveBeenCalled();
    await act(async () => button(screen.container, "Retry dispatcher creation")!.click());
    expect(mocks.create.mock.calls[1]).toEqual(mocks.create.mock.calls[0]);
    expect(mocks.savedTarget).toEqual(newTarget);
  });

  it.each([true, false])(
    "leaves the model to a host with a Dispatcher default: %s",
    async (hostChoosesModel) => {
      mocks.hostChoosesModel = hostChoosesModel;
      mocks.dispatcherSlot = readySlot;
      mocks.rotateSlot.mockResolvedValue(AsyncResult.success(readySlot));
      using screen = mountScreen();
      await act(async () =>
        button(screen.container, "Change First-Party Dispatcher, currently Dispatcher")!.click(),
      );
      act(() => button(screen.container, "Start new Dispatcher thread")!.click());
      await act(async () => button(screen.container, "Create dispatcher")!.click());
      expect(mocks.rotateSlot).toHaveBeenCalledOnce();
      const { input } = mocks.rotateSlot.mock.calls[0]![0];
      expect(input).toMatchObject({ projectId: "project-1", expectedRevision: 1 });
      expect(input.modelSelection).toEqual(hostChoosesModel ? undefined : thread.modelSelection);
    },
  );

  it("keeps orchestratorDraftSummaryAtom stable on ordinary keystrokes and updates on structural draft transitions", () => {
    const otherKey = orchestratorDraftKey(routedTarget);
    const replyBinding = {
      ...target,
      requestId: "ans-1",
      originTitle: "Dispatcher",
      excerpt: "Build passed",
    };
    const replyKey = answerReplyDraftKey(replyBinding);

    const initial = summarizeOrchestratorDrafts({});
    expect(
      summarizeOrchestratorDrafts({ [draftKey]: { text: "   ", attachments: [] } }, initial),
    ).toBe(initial);

    // Empty -> non-empty emits a new summary; ordinary keystrokes keep exact reference.
    const typedOne = summarizeOrchestratorDrafts(
      { [draftKey]: { text: "H", attachments: [] } },
      initial,
    );
    expect(typedOne).not.toBe(initial);
    expect(typedOne.nonEmptyDraftKeys).toEqual([draftKey]);
    const typedMore = summarizeOrchestratorDrafts(
      { [draftKey]: { text: "Hello world", attachments: [] } },
      typedOne,
    );
    expect(typedMore).toBe(typedOne);

    // Attachment, orchestratorSubmission, and orchestratorAnswerReply transitions update immediately.
    const withAttachment = summarizeOrchestratorDrafts(
      {
        [draftKey]: { text: "Hello world", attachments: [] },
        [otherKey]: { text: "", attachments: [image] },
      },
      typedMore,
    );
    expect(withAttachment).not.toBe(typedMore);
    expect(withAttachment.nonEmptyDraftKeys).toEqual([draftKey, otherKey]);

    const withSubmission = summarizeOrchestratorDrafts(
      {
        [draftKey]: { text: "Hello world", attachments: [] },
        [otherKey]: {
          text: "",
          attachments: [],
          orchestratorSubmission: { messageId: MessageId.make("sub-1"), text: "Hello" },
        },
      },
      withAttachment,
    );
    expect(withSubmission).toBe(withAttachment);

    const clearedOther = summarizeOrchestratorDrafts(
      { [draftKey]: { text: "Hello world", attachments: [] } },
      withSubmission,
    );
    expect(clearedOther).not.toBe(withSubmission);
    expect(clearedOther.nonEmptyDraftKeys).toEqual([draftKey]);

    const withReply = summarizeOrchestratorDrafts(
      {
        [draftKey]: { text: "Hello world", attachments: [] },
        [replyKey]: {
          text: "",
          attachments: [],
          orchestratorAnswerReply: { binding: replyBinding, selected: true },
        },
      },
      clearedOther,
    );
    expect(withReply).not.toBe(clearedOther);
    expect(withReply.replyDraftKey).toBe(replyKey);
    expect(withReply.answerReplyBindings.get(replyKey)).toEqual(replyBinding);

    // Verify the live derived atom notifies zero times across ordinary keystrokes.
    const notifications = vi.fn();
    const stop = testRegistry.subscribe(orchestratorDraftSummaryAtom, notifications);
    testRegistry.set(mocks.composerDraftsAtom!, {
      [draftKey]: { text: "A", attachments: [] },
    });
    expect(notifications).toHaveBeenCalledTimes(1);
    const summaryBefore = testRegistry.get(orchestratorDraftSummaryAtom);
    testRegistry.set(mocks.composerDraftsAtom!, {
      [draftKey]: { text: "AB", attachments: [] },
    });
    testRegistry.set(mocks.composerDraftsAtom!, {
      [draftKey]: { text: "ABC", attachments: [] },
    });
    expect(testRegistry.get(orchestratorDraftSummaryAtom)).toBe(summaryBefore);
    expect(notifications).toHaveBeenCalledTimes(1);
    testRegistry.set(mocks.composerDraftsAtom!, {
      [draftKey]: { text: "", attachments: [] },
    });
    expect(notifications).toHaveBeenCalledTimes(2);
    stop();
  });

  it("isolates keyboard animation frame updates to the tab footer without re-rendering MobileOrchestratorScreen", () => {
    using _screen = mountScreen();
    const screenBefore = mocks.screenRenders;
    const footerBefore = mocks.footerRenders;

    for (const height of [80, 160, 240, 320, 0]) {
      act(() => {
        mocks.keyboardFrameHeight = height;
        for (const listener of mocks.keyboardFrameListeners) listener();
      });
    }

    expect(mocks.footerRenders).toBeGreaterThanOrEqual(footerBefore + 5);
    expect(mocks.screenRenders).toBe(screenBefore);
  });
});
