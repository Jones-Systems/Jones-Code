/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { RegistryContext } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  presentThreadShell,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  DISPATCHER_SLOT_VERSION,
  type DispatcherSlotState,
} from "@t3tools/contracts/jones/dispatcher";
import type { ServerConfig } from "@t3tools/contracts/server";
import type {
  OrchestrationV2TurnItem,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { ThreadSwipeable } from "../../features/home/thread-swipe-actions";
import { scopedThreadKey } from "../../lib/scopedEntities";
import type { StoredPreferencesJson } from "../../persistence/mobile-database";
import { orchestrationEnvironment } from "../../state/orchestration";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { makeRawThreadShell } from "../../test-fixtures";
import { answerNoticeKey, type AnswerRecord } from "./answerNotices";
import type { DispatcherRecovery } from "./dispatcherFailure";
import { DispatcherFailureRecovery } from "./DispatcherFailureRecovery";
import { DispatcherFailoverHosts } from "./DispatcherFailoverHosts";
import { DispatcherHistoryDivider, useActiveDispatcherHistory } from "./DispatcherHistoryDivider";
import {
  resolveDispatcherHistorySessions,
  type DispatcherHistorySession,
} from "./dispatcherHistory";
import { DispatcherReceipt } from "./DispatcherReceipt";
import { useBoundDispatcherThreadKeys } from "./dispatcherSync";
import { orchestratorRequest } from "./draft";
import { orchestratorHideFor } from "./hiddenItems";
import { OrchestratorAnswerNotice } from "./OrchestratorAnswerNotice";
import { FINISHED_WINDOW_MS } from "./queues";
import { recentOrchestratorReceipt } from "./receipts";
import { useOrchestratorAnswers } from "./useOrchestratorAnswers";
import { useOrchestratorQueues } from "./useOrchestratorQueues";

const mocks = vi.hoisted(() => ({
  persisted: null as StoredPreferencesJson | null,
  savePreferencesJson: vi.fn(),
  baseFontSize: 16,
  openThread: vi.fn(),
  resolveThreadLink: vi.fn(),
  openWeb: vi.fn(),
  swipeClosed: vi.fn(),
  reply: vi.fn(),
  dismissSheet: undefined as (() => void) | undefined,
  loadHistory: vi.fn(),
  hasMoreHistory: false,
  storageFails: false,
  threadSubscriptions: [] as Array<{ environmentId: string; threadId: string }>,
  dispatcherEnvId: "vps" as EnvironmentId,
  initialSlot: {
    slot: "primary" as const,
    revision: 1,
    status: "ready" as const,
    binding: {
      threadId: "dispatcher-1" as ThreadId,
      projectId: "proj" as ProjectId,
      threadCreatedAt: "2026-12-25T00:00:00Z",
      updatedAt: "2026-12-25T00:00:00Z",
    },
    previousThreadId: null,
    modelSummary: null,
  } satisfies DispatcherSlotState,
  pushers: new Map<string, (slot: DispatcherSlotState) => void>(),
  shellTitles: new Map<string, { readonly title: string }>(),
  serverConfigsAtom: undefined as
    | Atom.Writable<
        ReadonlyMap<
          EnvironmentId,
          { environment: { capabilities: { dispatcherSlotVersion?: string } } }
        >
      >
    | undefined,
  threadsAtom: undefined as Atom.Writable<readonly EnvironmentThreadShell[]> | undefined,
  holdingAtom: undefined as Atom.Writable<boolean> | undefined,
  environmentsAtom: undefined as
    | Atom.Writable<
        readonly {
          readonly environmentId: EnvironmentId;
          readonly isEnabled: boolean;
          readonly connectionState: string;
        }[]
      >
    | undefined,
  shellStatusAtom: undefined as Atom.Writable<{ readonly status: string }> | undefined,
}));

function Host({ children }: { children?: ReactNode }) {
  return <div>{children}</div>;
}

vi.mock("react-native", () => ({
  AppState: { addEventListener: () => ({ remove: () => {} }) },
  Keyboard: { dismiss: vi.fn() },
  Platform: { OS: process.env.T3_MOBILE_TEST_PLATFORM ?? "ios" },
  ScrollView: Host,
  StyleSheet: { hairlineWidth: 1, create: (styles: unknown) => styles },
  Modal: ({
    children,
    presentationStyle,
    visible,
    onDismiss,
    onRequestClose,
  }: {
    children: ReactNode;
    presentationStyle: string;
    visible: boolean;
    onDismiss?: () => void;
    onRequestClose: () => void;
  }) => {
    mocks.dismissSheet = onDismiss;
    return visible ? (
      <section role="dialog" data-presentation={presentationStyle}>
        {children}
        <button onClick={onRequestClose} aria-label="Simulate system back" />
      </section>
    ) : null;
  },
  View: ({
    children,
    style,
    className,
  }: {
    children: ReactNode;
    style?: React.CSSProperties;
    className?: string;
  }) => (
    <div style={style} className={className}>
      {children}
    </div>
  ),
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
    accessibilityHint,
    accessibilityRole,
    accessibilityState,
    className,
  }: {
    children: ReactNode;
    onPress: () => void;
    accessibilityLabel?: string;
    accessibilityHint?: string;
    accessibilityRole?: string;
    accessibilityState?: { expanded?: boolean };
    className?: string;
  }) => (
    <button
      role={accessibilityRole}
      className={className}
      aria-label={accessibilityLabel ?? accessibilityHint}
      aria-expanded={accessibilityState?.expanded}
      onClick={onPress}
    >
      {children}
    </button>
  ),
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: Host,
  SafeAreaView: ({ children, style }: { children: ReactNode; style?: React.CSSProperties }) => (
    <div data-safe-area="" style={style}>
      {children}
    </div>
  ),
}));
vi.mock("expo-secure-store", () => ({}));
vi.mock("expo-sqlite", () => ({}));
vi.mock("../../lib/runtime", async () => {
  const Effect = await import("effect/Effect");
  const Layer = await import("effect/Layer");
  const Option = await import("effect/Option");
  const { MobileDatabase } = await import("../../persistence/mobile-database");
  const { MobileSecureStorage } = await import("../../persistence/mobile-secure-storage");
  const { layer } = await import("../../persistence/mobile-preferences");
  const database = Layer.succeed(
    MobileDatabase,
    MobileDatabase.of({
      loadCache: () => Effect.succeedNone,
      listCache: () => Effect.succeed([]),
      saveCache: () => Effect.void,
      removeCache: () => Effect.void,
      clearCacheKind: () => Effect.void,
      clearEnvironmentCache: () => Effect.void,
      clearAllCaches: Effect.void,
      inspectCaches: Effect.succeed([]),
      loadPreferencesJson: Effect.sync(() => Option.fromNullOr(mocks.persisted)),
      savePreferencesJson: (payload, updatedAt) =>
        Effect.sync(() => {
          mocks.savePreferencesJson(payload, updatedAt);
          if (mocks.storageFails) throw new Error("Disk full");
          mocks.persisted = { payload, updatedAt };
        }),
    }),
  );
  const secureStorage = Layer.succeed(
    MobileSecureStorage,
    MobileSecureStorage.of({
      getItem: () => Effect.succeed(null),
      setItem: () => Effect.void,
      removeItem: () => Effect.void,
    }),
  );
  return { layer: layer.pipe(Layer.provide([database, secureStorage])) };
});
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({
    children,
    numberOfLines,
    className,
    accessibilityRole,
    style,
  }: {
    children: ReactNode;
    numberOfLines?: number;
    className?: string;
    accessibilityRole?: string;
    style?: React.CSSProperties;
  }) => (
    <span
      className={className}
      style={style}
      data-foreground={style?.color}
      data-number-of-lines={numberOfLines}
      data-role={accessibilityRole}
    >
      {children}
    </span>
  ),
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    accessibilityLabel,
    onPress,
  }: {
    label: string;
    accessibilityLabel?: string;
    onPress: () => void;
  }) => (
    <button aria-label={accessibilityLabel ?? label} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({
    children,
    style,
    contentContainerStyle,
  }: {
    children: ReactNode;
    style?: React.CSSProperties;
    contentContainerStyle?: React.CSSProperties;
  }) => (
    <div data-scroll-sheet="" style={style}>
      <div data-scroll-content="" style={contentContainerStyle}>
        {children}
      </div>
    </div>
  ),
}));
vi.mock("../../components/ui/useControlTheme", () => ({
  useControlTheme: () => ({ colors: { "--color-screen": "#101010" } }),
}));
vi.mock("../../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ appearance: { baseFontSize: mocks.baseFontSize } }),
}));
vi.mock("../../features/files/FileMarkdownPreview", () => ({
  useMarkdownPreviewStyles: () => ({ nativeTextStyle: {} }),
}));
vi.mock("../../features/home/thread-swipe-actions", () => ({
  ThreadSwipeable: ({
    children,
    fullSwipeAction,
    onDelete,
    primaryAction,
    secondaryAction,
  }: ComponentProps<typeof ThreadSwipeable>) => (
    <div data-secondary-action={secondaryAction === null ? "none" : "present"}>
      {children(mocks.swipeClosed, {
        accessibilityActions: [{ name: "swipePrimary", label: primaryAction.accessibilityLabel }],
        onAccessibilityAction: ({ nativeEvent }) => {
          if (nativeEvent.actionName === "swipePrimary") primaryAction.onPress();
        },
      })}
      <button
        aria-label={`Full left swipe: ${primaryAction.accessibilityLabel}`}
        onClick={fullSwipeAction === "primary" ? primaryAction.onPress : onDelete}
      />
      <button aria-label={`Partial left swipe: ${primaryAction.accessibilityLabel}`} />
      <button aria-label={`Cancelled left swipe: ${primaryAction.accessibilityLabel}`} />
    </div>
  ),
}));
vi.mock("../../features/threads/useOpenThreadLink", () => ({
  useOpenThreadLink: () => mocks.openThread,
}));
vi.mock("../../components/ui/Notice", () => ({
  Notice: ({ message }: { message: string }) => <p>{message}</p>,
}));
vi.mock("../../lib/commandMetadata", () => ({ makeQueuedMessageMetadata: vi.fn() }));
vi.mock("../../lib/copyTextWithHaptic", () => ({ tryCopyTextWithHaptic: vi.fn() }));
vi.mock("../../lib/openExternalUrl", () => ({ tryOpenWebLink: mocks.openWeb }));
vi.mock("../../native/SelectableMarkdownText", () => ({
  SelectableMarkdownText: ({
    markdown,
    onLinkPress,
  }: {
    markdown: string;
    onLinkPress: (href: string) => void;
  }) => (
    <div>
      <pre>{markdown}</pre>
      {[...markdown.matchAll(/\[([^\]]+)\]\(([^)]+)\)/g)].map(([, label, href]) => (
        <button key={href} aria-label={label} onClick={() => onLinkPress(href!)} />
      ))}
    </div>
  ),
}));
vi.mock("../../state/atom-registry", () => ({
  get appAtomRegistry() {
    return registry;
  },
}));
vi.mock("../../state/entities", () => ({
  resolveThreadLink: mocks.resolveThreadLink,
  useThreadShell: () => null,
}));
vi.mock("../../state/orchestration", () => ({ orchestrationEnvironment: { turnItem: vi.fn() } }));
vi.mock("@t3tools/client-runtime/state/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@t3tools/client-runtime/state/runtime")>();
  const { Atom } = await import("effect/reactivity");
  const Effect = await import("effect/Effect");
  const Queue = await import("effect/Queue");
  const Stream = await import("effect/Stream");
  const family = Atom.family((environmentId: string) =>
    Atom.make(
      Stream.callback<DispatcherSlotState>((queue) =>
        Effect.sync(() => {
          Queue.offerUnsafe(queue, mocks.initialSlot);
          mocks.pushers.set(environmentId, (next) => {
            Queue.offerUnsafe(queue, next);
          });
        }),
      ),
    ),
  );
  return {
    ...actual,
    createEnvironmentRpcSubscriptionAtomFamily:
      () =>
      ({ environmentId }: { environmentId: string }) =>
        family(environmentId),
    createEnvironmentRpcCommand: (_: unknown, options: { label: string }) => options,
  };
});
vi.mock("../../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../../connection/catalog", () => ({ environmentCatalog: {} }));
vi.mock("../../lib/appState", () => ({
  subscribeAppActive: () => () => {},
}));
vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const environmentServerConfigsAtom = Atom.make<
    ReadonlyMap<
      EnvironmentId,
      { environment: { capabilities: { dispatcherSlotVersion?: string } } }
    >
  >(
    new Map([
      [
        mocks.dispatcherEnvId,
        { environment: { capabilities: { dispatcherSlotVersion: DISPATCHER_SLOT_VERSION } } },
      ],
    ]),
  );
  mocks.serverConfigsAtom = environmentServerConfigsAtom;
  return { environmentServerConfigsAtom };
});
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: (
    environments: ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
  ) => new Set(environments.map((entry) => entry.environmentId)),
}));
vi.mock("../../state/shell", async () => {
  const { Atom } = await import("effect/reactivity");
  const statusAtom = Atom.make({ status: "live" });
  mocks.shellStatusAtom = statusAtom;
  return {
    environmentShell: {
      stateValueAtom: () => statusAtom,
    },
  };
});
vi.mock("../../state/threads", async () => {
  const Effect = await import("effect/Effect");
  const { Atom } = await import("effect/reactivity");
  const steadyNavigationThreadShellsAtom = Atom.make<readonly EnvironmentThreadShell[]>([]);
  const steadyShellsHoldingAtom = Atom.make(false);
  mocks.threadsAtom = steadyNavigationThreadShellsAtom;
  mocks.holdingAtom = steadyShellsHoldingAtom;
  const run = (_registry: unknown, input: unknown) => Effect.sync(() => mocks.loadHistory(input));
  const load = { label: "history", run };
  return {
    steadyNavigationThreadShellsAtom,
    steadyShellsHoldingAtom,
    environmentThreadShells: {
      threadShellAtom: Atom.family((ref: ScopedThreadRef) =>
        Atom.make(() => mocks.shellTitles.get(`${ref.environmentId}:${ref.threadId}`) ?? null),
      ),
    },
    environmentThreadDetails: { stateAtom: vi.fn() },
    threadEnvironment: { prepareTurn: load, dispatchPreparedTurn: load, loadEarlierHistory: load },
    useEnvironmentThread: (environmentId: string | null, threadId: string | null) => {
      if (environmentId !== null && threadId !== null) {
        mocks.threadSubscriptions.push({ environmentId, threadId });
      }
      const matches = threadId === projection.thread.id;
      return {
        data: matches ? Option.some(projection) : Option.none(),
        status: matches ? "live" : "empty",
        error: Option.none(),
        history: { hasMoreHistory: mocks.hasMoreHistory, historyCursor: "older", loading: false },
      };
    },
  };
});
vi.mock("../../state/workspace", async () => {
  const { Atom } = await import("effect/reactivity");
  const environmentsAtom = Atom.make<
    readonly {
      readonly environmentId: EnvironmentId;
      readonly isEnabled: boolean;
      readonly connectionState: string;
    }[]
  >([
    {
      environmentId: EnvironmentId.make("vps"),
      isEnabled: true,
      connectionState: "connected",
    },
  ]);
  mocks.environmentsAtom = environmentsAtom;
  return {
    workspaceConnections: { environmentsAtom },
  };
});
vi.mock("../../state/queries", () => ({ useTurnItemDetail: () => ({}) }));
vi.mock("../../state/use-thread-outbox", () => ({ useThreadOutboxMessages: () => ({}) }));
vi.mock("./dispatcherPreamble", () => ({ nextDispatcherPreamble: vi.fn() }));
vi.mock("./useDispatcherResend", () => ({
  useDispatcherResend: () => ({ canResend: false, resend: vi.fn() }),
}));

const dispatcher = {
  environmentId: EnvironmentId.make("vps"),
  threadId: ThreadId.make("dispatcher"),
};
const destination = {
  environmentId: EnvironmentId.make("laptop"),
  threadId: ThreadId.make("research"),
};
const thread = presentThreadShell(
  dispatcher.environmentId,
  makeRawThreadShell({ id: dispatcher.threadId }),
);
const at = DateTime.makeUnsafe("2026-12-01T03:00:00Z");
const runId = RunId.make("run");
const sentMessage =
  "Find the full build results for the two most recent builds.\nKeep the failing job names and exact errors.\n\nInclude links to both runs and summarize which failures are new.";
const request = {
  id: MessageId.make("request-message"),
  threadId: dispatcher.threadId,
  runId,
  role: "user",
  createdBy: "user",
  creationSource: "mobile",
  createdAt: at,
  updatedAt: at,
  streaming: false,
  attachments: [
    { type: "image", id: "report", name: "report [1].png", mimeType: "image/png", sizeBytes: 42 },
  ] as readonly ChatAttachment[],
  text: orchestratorRequest(sentMessage, "request-id"),
};
const threadHref = "t3-thread://v2/laptop/research";
type RoutingItem = Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>;
const routedItem = {
  id: TurnItemId.make("routing-item"),
  threadId: dispatcher.threadId,
  runId,
  type: "dynamic_tool",
  ordinal: 1,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  title: null,
  startedAt: DateTime.add(at, { seconds: 2 }),
  completedAt: DateTime.add(at, { seconds: 3 }),
  updatedAt: DateTime.add(at, { seconds: 3 }),
  toolName: "t3-code.t3_thread_send",
  status: "completed",
  input: { ...destination, clientRequestId: "request-id:send" },
  output: {
    threadId: destination.threadId,
    runId: "routed-run",
    delivery: "queued",
    link: threadHref,
  },
} satisfies RoutingItem;
const webHref = "https://example.com/results";
const markdown = `### Build results\n\n**Tests passed.** [Research](${threadHref}) and [Web results](${webHref}).`;
const response = {
  ...request,
  id: MessageId.make("answer-message"),
  role: "assistant",
  createdBy: "agent",
  creationSource: "provider",
  text: `## Jones mobile answer v1: request-id\n\n${markdown}`,
};
const completed = {
  thread: { id: dispatcher.threadId, title: "VPS dispatcher" },
  runs: [
    {
      id: runId,
      userMessageId: request.id,
      threadId: dispatcher.threadId,
      status: "completed",
      startedAt: at as typeof at | null,
    },
  ],
  messages: [request, response],
  turnItems: [] as ReadonlyArray<RoutingItem>,
  visibleTurnItems: [],
  runtimeRequests: [],
  nodes: [],
};
let projection = completed;

const steered = {
  ...request,
  id: MessageId.make("steered-message"),
  updatedAt: DateTime.add(at, { seconds: 1 }),
  text: orchestratorRequest("Include failed runs from the preview branch too.", "steered-id"),
};
const cancelledQueueRun = {
  ...completed.runs[0]!,
  id: RunId.make("cancelled-queue-run"),
  userMessageId: steered.id,
  status: "cancelled",
  startedAt: null,
};
const steeredProjection = {
  ...completed,
  runs: [...completed.runs, cancelledQueueRun],
  messages: [request, steered],
  turnItems: [routedItem],
};

function Status({
  latestSubmitted,
  canReadOriginal,
}: {
  latestSubmitted: MessageId;
  canReadOriginal: boolean;
}) {
  const { notices, dismiss } = useOrchestratorAnswers(dispatcher);
  const detail = projection as unknown as OrchestrationV2ThreadProjection;
  const receipt = recentOrchestratorReceipt(
    dispatcher.environmentId,
    detail,
    latestSubmitted,
    "request",
  );
  return (
    <>
      {notices.map((answer) => (
        <OrchestratorAnswerNotice
          key={answerNoticeKey(answer)}
          answer={answer}
          canReadOriginal={canReadOriginal}
          replyEnabled
          onReply={mocks.reply}
          onDismiss={() => dismiss(answer)}
        />
      ))}
      {receipt ? (
        <DispatcherReceipt
          thread={thread}
          latestSubmitted={latestSubmitted}
          showReceipts
          receipt={receipt}
          projection={detail}
        />
      ) : null}
    </>
  );
}

const unconfirmed = "Destination unconfirmed. Open the dispatcher for details.";
let container: HTMLElement;
let root: Root;
let registry: AtomRegistry.AtomRegistry;

function mount() {
  registry = AtomRegistry.make();
  root = createRoot(container);
}

async function renderStatus(latestSubmitted = request.id, canReadOriginal = true) {
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={registry}>
        <Status latestSubmitted={latestSubmitted} canReadOriginal={canReadOriginal} />
      </RegistryContext.Provider>,
    ),
  );
}

async function remount() {
  await act(async () => root.unmount());
  registry.dispose();
  mount();
}

async function restart() {
  await remount();
  await renderStatus();
}

async function click(label: string) {
  const surface = container.querySelector('[role="dialog"]') ?? container;
  const button = surface.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  expect(button).not.toBeNull();
  await act(async () => button!.click());
}

function saved(): readonly AnswerRecord[] {
  return mocks.persisted
    ? (JSON.parse(mocks.persisted.payload).mobileOrchestratorAnswers ?? [])
    : [];
}

describe("Orchestrator answer and dispatcher status", () => {
  beforeEach(() => {
    projection = completed;
    mocks.persisted = null;
    mocks.baseFontSize = 16;
    mocks.resolveThreadLink.mockReset().mockReturnValue(destination);
    mocks.openThread.mockClear();
    mocks.openWeb.mockClear();
    mocks.reply.mockClear();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    mount();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    registry.dispose();
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("uses the subject-first layout and scales the primary original text beneath the Answer", async () => {
    projection = { ...completed, turnItems: [routedItem] };
    await renderStatus();
    const answer = container.querySelector('[aria-label="Open the full answer"]');
    const receipt = container.querySelector('[aria-label="Routing receipt"]');
    const subject = answer?.firstElementChild?.textContent;
    expect(subject).toMatch(/^#[A-F0-9]{4} · Find the full build results/);
    expect(receipt?.textContent).toContain(subject);
    expect(
      (answer?.parentElement?.parentElement as HTMLElement | null)?.style.borderLeftColor,
    ).toBeTruthy();
    expect(container.textContent).not.toContain("Dispatcher sent");

    await click("Open the full answer");
    const sheet = container.querySelector('[role="dialog"]')!;
    const scroll = sheet.querySelector("[data-scroll-content]")!;
    const title = sheet.querySelector<HTMLElement>('[data-role="header"]');
    expect(title?.style.fontSize).toBe("21px");
    expect(sheet.querySelector('[role="tablist"], [role="tab"]')).toBeNull();
    expect(scroll.querySelector("pre")?.textContent).toBe(markdown);
    expect(scroll.textContent).not.toContain(sentMessage);
    expect(scroll.querySelector(".h-px.bg-foreground-muted")).not.toBeNull();

    await click("Original request");
    const original = [...scroll.querySelectorAll("span")].find(
      ({ textContent }) => textContent === sentMessage,
    );
    expect(original?.className).toBe("text-foreground");
    expect(original?.style.fontSize).toBe("16px");
    expect(scroll.textContent?.indexOf(markdown)).toBeLessThan(
      scroll.textContent?.indexOf(sentMessage) ?? 0,
    );

    mocks.baseFontSize = 20;
    await renderStatus();
    expect(original?.style.fontSize).toBe("20px");
    expect(original?.style.lineHeight).toBe("29");
    expect(title?.style.fontSize).toBe("26px");
    await click("Original request");
    expect(scroll.textContent).not.toContain(sentMessage);
    expect(scroll.querySelector("pre")?.textContent).toBe(markdown);
  });

  it("keeps an unauthorized original unavailable", async () => {
    await renderStatus(request.id, false);
    await click("Open the full answer");
    await click("Original request");
    const sheet = container.querySelector('[role="dialog"]');
    expect(sheet?.textContent).toContain("Original request unavailable.");
    expect(sheet?.textContent).not.toContain(sentMessage);
  });

  it("shows attachment names with the verified empty body after the original leaves the projection", async () => {
    const attachment = {
      type: "image",
      id: "image",
      name: "build.png",
      mimeType: "image/png",
      sizeBytes: 42,
    } as const;
    projection = {
      ...completed,
      messages: [
        { ...request, text: orchestratorRequest("", "request-id"), attachments: [attachment] },
        response,
      ],
    };
    await renderStatus();
    expect(saved()).toContainEqual(
      expect.objectContaining({ kind: "answer", sourceMessageId: request.id }),
    );
    const persisted = mocks.persisted!;
    mocks.persisted = {
      ...persisted,
      payload: JSON.stringify({
        ...JSON.parse(persisted.payload),
        mobileDispatcherRecoveries: [
          {
            ...dispatcher,
            messageId: request.id,
            routingRequestId: "request-id",
            text: "",
            attachmentNames: [attachment.name],
            attachmentIds: [attachment.id],
          },
        ],
      }),
    };
    projection = { ...completed, messages: [response] };
    await restart();
    await click("Open the full answer");
    await click("Original request");
    const sheet = container.querySelector('[role="dialog"]');
    expect(sheet?.textContent).toContain("Attachments without a message.");
    expect(sheet?.textContent).toContain("Attachments: build.png");
  });

  it("opens a requested receipt with the exact original text and a verified scoped link", async () => {
    projection = { ...completed, turnItems: [routedItem] };
    await renderStatus();
    expect(container.textContent).toContain(sentMessage);
    expect(container.textContent).not.toContain("Dispatcher sent");
    await click("Routing receipt");
    const sheet = container.querySelector('[role="dialog"][data-presentation="fullScreen"]');
    expect(
      [...sheet!.querySelectorAll("span")].some((node) => node.textContent === sentMessage),
    ).toBe(true);
    expect(sheet!.querySelector("pre")?.textContent).toContain("Request ID request");
    expect(sheet!.querySelector("pre")?.textContent).toContain("report");
    expect(sheet!.querySelector("pre")?.textContent).toContain("Verified routing");
    expect(sheet!.querySelector("pre")?.textContent).toContain(markdown);
    await click("Open Thread");
    expect(mocks.openThread).toHaveBeenCalledExactlyOnceWith(destination);
  });

  it("keeps a failed request dismissed through preference hydration and projection replay", async () => {
    projection = {
      ...completed,
      runs: [{ ...completed.runs[0]!, status: "failed" }],
      messages: [request],
    };
    await renderStatus();
    expect(container.textContent).toContain("Dispatcher failed");
    await click("Full left swipe: Dismiss failure notification");
    expect(container.textContent).not.toContain("Dispatcher failed");
    await restart();
    expect(container.textContent).not.toContain("Dispatcher failed");
    projection = completed;
    await renderStatus();
    expect(container.querySelectorAll('[aria-label="Open the full answer"]')).toHaveLength(1);
  });

  it("clears the working tile after normal completion", async () => {
    projection = {
      ...completed,
      runs: [{ ...completed.runs[0]!, status: "running" }],
      messages: [request],
    };
    await renderStatus();
    expect(container.textContent).toContain("Dispatcher is working");

    projection = { ...completed, messages: [request] };
    await renderStatus();
    expect(container.textContent).not.toContain("Dispatcher is working");
    expect(container.textContent).not.toContain("Dispatcher finished");
    expect(container.textContent).not.toContain("Dispatcher sent");
  });

  it("follows a projected retry by request ID while the selected message is stale", async () => {
    const retry = {
      ...request,
      id: MessageId.make("retry-message"),
      runId: RunId.make("retry-run"),
    };
    const adjacent = {
      ...retry,
      id: MessageId.make("adjacent-message"),
      text: orchestratorRequest("Adjacent request", "request-id-next"),
    };
    projection = {
      ...completed,
      messages: [request, retry, adjacent],
      runs: [
        { ...completed.runs[0]!, status: "failed" },
        { ...completed.runs[0]!, id: retry.runId, userMessageId: retry.id },
      ],
      turnItems: [{ ...routedItem, runId: retry.runId }],
    };
    await renderStatus(request.id);
    expect(container.querySelectorAll('[aria-label="Routing receipt"]')).toHaveLength(1);
    expect(container.textContent).not.toContain("Dispatcher failure");
    await renderStatus(adjacent.id);
    expect(container.querySelector('[aria-label="Routing receipt"]')).toBeNull();
  });

  it("shows the receipt only for the request named by its operation after a steer", async () => {
    projection = steeredProjection;
    await renderStatus(steered.id);
    expect(container.textContent).not.toContain("Routing receipt");
    expect(container.textContent).not.toContain("Cancelled before start");
    await renderStatus(request.id);
    expect(container.textContent).toContain("Routing receipt");
    await click("Routing receipt");
    await click("Open Thread");
    expect(mocks.openThread).toHaveBeenCalledExactlyOnceWith(destination);
  });

  it("promotes a steered receipt only when full work-log detail proves its own destination", async () => {
    const detail = Atom.make<AsyncResult.AsyncResult<{ item: RoutingItem }>>(AsyncResult.initial());
    const turnItem = vi.spyOn(orchestrationEnvironment, "turnItem").mockReturnValue(detail);
    projection = {
      ...steeredProjection,
      turnItems: [
        {
          ...routedItem,
          input: { truncated: true, summary: "Long message" },
          output: compactDynamicToolOutput(routedItem.output),
          outputOmitted: true,
        },
      ],
    };
    await renderStatus(steered.id);
    expect(container.textContent).not.toContain("Routing receipt");
    expect(turnItem).toHaveBeenCalledWith({
      environmentId: dispatcher.environmentId,
      input: expect.objectContaining({ threadId: dispatcher.threadId, itemId: routedItem.id }),
    });
    await act(async () => registry.set(detail, AsyncResult.success({ item: routedItem })));
    expect(container.textContent).not.toContain("Routing receipt");
    await act(async () =>
      registry.set(
        detail,
        AsyncResult.success({
          item: { ...routedItem, input: { ...destination, clientRequestId: "steered-id:send" } },
        }),
      ),
    );
    expect(container.textContent).toContain("Routing receipt");
  });

  it("keeps the first request's send separate from an answer for the steered request", async () => {
    projection = {
      ...steeredProjection,
      messages: [
        request,
        steered,
        {
          ...response,
          text: "## Jones mobile answer v1: steered-id\n\nPreview results are ready.",
        },
      ],
    };
    await renderStatus(steered.id);
    expect(container.textContent).not.toContain("Dispatcher finished");
    expect(container.textContent).not.toContain("Routing receipt");
    expect(container.textContent).not.toContain("Open Thread");
  });

  it("shows one actionable card when a direct answer arrives", async () => {
    projection = { ...completed, messages: [request] };
    await renderStatus();
    expect(container.textContent).not.toContain(unconfirmed);
    expect(container.textContent).not.toContain("Dispatcher finished");
    expect(container.textContent).not.toContain("Dispatcher sent");
    projection = completed;
    await renderStatus();
    expect(container.textContent).toContain("Answer · VPS dispatcher");
    expect(container.textContent).not.toContain("Dispatcher answer");
    expect(container.querySelectorAll('[aria-label="Open the full answer"]')).toHaveLength(1);
    expect(container.textContent).not.toContain("Dispatcher finished");
    expect(container.textContent).not.toContain(unconfirmed);
  });

  it("shows a routed wake answer without treating it as a direct receipt", async () => {
    const wakeRunId = RunId.make("wake-run");
    const wake = {
      ...request,
      id: MessageId.make("wake"),
      runId: wakeRunId,
      createdBy: "agent",
      creationSource: "server",
      text: "Result from research: fulfilled",
      notification: {
        source: { kind: "background_task" },
        outcome: "completed",
        summary: "Result from Research thread: fulfilled",
        detail:
          "Result data\n\nCorrelation: dependency dependency-1; request native-request; message sent-message; target Receiving thread Research thread (research); environment laptop.",
      },
    };
    projection = {
      ...completed,
      messages: [request, wake, { ...response, runId: wakeRunId }],
      turnItems: [routedItem],
      runs: [
        ...completed.runs,
        {
          id: wakeRunId,
          userMessageId: wake.id,
          threadId: dispatcher.threadId,
          status: "completed",
          startedAt: at,
        },
      ],
    };
    await renderStatus();
    expect(container.textContent).toContain("Answer · Research thread");
    expect(container.textContent).toContain("Routing receipt");
    expect(saved()).toContainEqual(expect.objectContaining({ kind: "answer", direct: false }));
    await click("Open the full answer");
    expect(container.querySelector('[data-role="header"]')?.textContent).toBe("Research thread");
    await click("Reply");
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    // iOS waits for sheet dismissal. Android delivers the reply immediately.
    expect(mocks.reply).toHaveBeenCalledTimes(
      process.env.T3_MOBILE_TEST_PLATFORM === "android" ? 1 : 0,
    );
    await act(async () => mocks.dismissSheet?.());
    expect(mocks.reply).toHaveBeenCalledExactlyOnceWith({
      ...dispatcher,
      requestId: "request-id",
      originTitle: "Research thread",
      origin: destination,
      excerpt: "Build results",
    });
  });

  it("renders a scrollable Markdown sheet and keeps the notice after opening and following links", async () => {
    await renderStatus();
    const before = mocks.persisted?.payload;
    expect(saved()).toContainEqual(expect.objectContaining({ kind: "answer", markdown }));
    await click("Open the full answer");
    const sheet = container.querySelector('[role="dialog"][data-presentation="pageSheet"]');
    expect(sheet?.querySelector("[data-scroll-sheet] pre")?.textContent).toBe(markdown);
    await click("Web results");
    expect(mocks.openWeb).toHaveBeenCalledWith(webHref, "markdown-link");
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    await click("Research");
    expect(mocks.resolveThreadLink).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining(destination),
      dispatcher.environmentId,
    );
    expect(mocks.openThread).toHaveBeenCalledWith(destination);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(container.textContent).toContain("Answer · VPS dispatcher");
    expect(mocks.persisted?.payload).toBe(before);

    projection = {
      ...completed,
      runs: [],
      messages: [
        {
          ...request,
          id: MessageId.make("next"),
          text: orchestratorRequest("Next request", "next"),
        },
      ],
    };
    await restart();
    expect(container.textContent).toContain("Answer · VPS dispatcher");
    expect(saved()).toContainEqual(
      expect.objectContaining({ kind: "answer", requestId: "request-id" }),
    );
    expect(saved()).toContainEqual(expect.objectContaining({ kind: "request", requestId: "next" }));
  });

  it.each(["Close", "Simulate system back"])("closes the answer sheet via %s", async (label) => {
    await renderStatus();
    await click("Open the full answer");
    await click(label);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(container.textContent).toContain("Answer · VPS dispatcher");
    expect(mocks.reply).not.toHaveBeenCalled();
  });

  const suppliedAnswer =
    "## Jones mobile answer v1: c7abc8eb-b03c-41db-9572-8eeda1c463e7\n\n**No.** As of **11:24 AM EST**, your laptop still had the **December 3** Jones Code build installed and running. The **December 4** build had finished downloading and was staged for installation at **10:46 AM EST**. [Clarify Install Status and Updates](t3-thread://v2/8750edf7-486b-41ac-81ce-cd50dfeb71eb/0231787b-598e-4cea-ae46-8ec24e34565f)";
  it.each([
    ["one paragraph", suppliedAnswer, "Clarify Install Status and Updates"],
    [
      "multiple Markdown sections",
      suppliedAnswer +
        "\n\n### Install log\n\n- Downloaded\n- Staged\n\n```text\nwaiting for install\n```\n\n### Notes\n\n" +
        "An extended update with a **status** line.\n\n".repeat(25) +
        "[Local update thread](t3-thread://v1/install-status)",
      "Local update thread",
    ],
  ])("shows the full body for %s and resolves its thread link", async (_, answer, label) => {
    projection = {
      ...completed,
      messages: [
        {
          ...request,
          text: orchestratorRequest(sentMessage, "c7abc8eb-b03c-41db-9572-8eeda1c463e7"),
        },
        { ...response, text: answer },
      ],
    };
    await renderStatus();
    await click("Open the full answer");
    const sheet = container.querySelector('[role="dialog"]');
    expect(sheet?.querySelector('[data-role="header"]')?.textContent).toBe("VPS dispatcher");
    expect(sheet?.querySelector("pre")?.textContent).toBe(
      answer.split("\n\n").slice(1).join("\n\n"),
    );
    expect(sheet?.querySelector<HTMLElement>("[data-safe-area]")?.style.flexGrow).toBe("1");
    expect(sheet?.querySelector<HTMLElement>("[data-safe-area]")?.style.backgroundColor).toBe(
      "rgb(16, 16, 16)",
    );
    expect(sheet?.querySelector<HTMLElement>("[data-scroll-sheet]")?.style.flexGrow).toBe("1");
    expect(sheet?.querySelector<HTMLElement>("[data-scroll-content]")?.style.flexGrow).toBe("1");
    await click(label);
    expect(mocks.resolveThreadLink).toHaveBeenCalledWith(
      expect.any(Function),
      label === "Local update thread"
        ? expect.objectContaining({ threadId: "install-status" })
        : expect.objectContaining({
            environmentId: "8750edf7-486b-41ac-81ce-cd50dfeb71eb",
            threadId: "0231787b-598e-4cea-ae46-8ec24e34565f",
          }),
      dispatcher.environmentId,
    );
    expect(mocks.openThread).toHaveBeenCalledExactlyOnceWith(destination);
    expect(mocks.reply).not.toHaveBeenCalled();
  });

  it.each(["Dismiss answer", "Full left swipe: Dismiss answer"])(
    "persists dismissal via %s and suppresses the direct fallback on replay",
    async (label) => {
      await renderStatus();
      expect(container.textContent).toContain("Answer · VPS dispatcher");
      await click(label);
      expect(container.textContent).not.toContain("Answer · VPS dispatcher");
      expect(saved()).toEqual([
        expect.objectContaining({ kind: "dismissed", requestId: "request-id", direct: true }),
      ]);
      await restart();
      expect(container.textContent).not.toContain("Answer · VPS dispatcher");
      expect(container.textContent).not.toContain(unconfirmed);
    },
  );
  it("keeps a saved answer actionable after a legacy alert dismissal and reconnect", async () => {
    await renderStatus();
    const persisted = mocks.persisted!;
    mocks.persisted = {
      ...persisted,
      payload: JSON.stringify({
        ...JSON.parse(persisted.payload),
        mobileOrchestratorNoticeDismissals: [
          { ...dispatcher, requestId: "request-id", kind: "answer" },
        ],
      }),
    };
    await restart();
    await renderStatus();
    expect(container.textContent).not.toContain("Dispatcher answer");
    expect(container.querySelectorAll('[aria-label="Open the full answer"]')).toHaveLength(1);
    await click("Partial left swipe: Dismiss answer");
    await click("Cancelled left swipe: Dismiss answer");
    await click("Open the full answer");
    expect(container.querySelector('[role="dialog"]')?.querySelector("pre")?.textContent).toBe(
      markdown,
    );
    await click("Reply");
    await act(async () => mocks.dismissSheet?.());
    expect(mocks.reply).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ...dispatcher, requestId: "request-id" }),
    );
  });

  describe("finished requests kept on this device", () => {
    const later = {
      ...completed.runs[0]!,
      id: RunId.make("later-run"),
      userMessageId: MessageId.make("clarification-reply"),
    };
    const finished: DispatcherRecovery = {
      ...dispatcher,
      messageId: request.id,
      routingRequestId: "request-id",
      text: sentMessage,
      attachmentNames: [],
      attachments: [],
      attachmentIds: [],
      runId,
      terminalStatus: "completed",
    };
    const outOfView = { ...completed, runs: [later], messages: [] };
    const actions = {
      onChangeModel: vi.fn(),
      onChangeDispatcher: vi.fn(),
      onOpenDispatcher: vi.fn(),
    };
    const show = async (view: typeof projection) => {
      projection = view;
      const receipt = { thread, latestSubmitted: null, onStartOnFallback: vi.fn() };
      await act(async () =>
        root.render(
          <RegistryContext.Provider value={registry}>
            <DispatcherFailureRecovery
              {...actions}
              receipt={receipt}
              retryDispatcher={() => null}
            />
          </RegistryContext.Provider>,
        ),
      );
    };
    const open = async (
      records: readonly DispatcherRecovery[],
      view: typeof projection = outOfView,
    ) => {
      await remount();
      const payload = JSON.stringify({ mobileDispatcherRecoveries: records });
      mocks.persisted = { payload, updatedAt: 1 };
      await show(view);
    };

    beforeEach(() => {
      mocks.loadHistory.mockReset().mockReturnValue({ _tag: "loaded" });
      mocks.hasMoreHistory = true;
      mocks.storageFails = false;
      mocks.threadSubscriptions = [];
    });

    it("loads no history for finished requests out of view", async () => {
      const older = [1, 2, 3].map((index) => ({
        ...finished,
        messageId: MessageId.make(`old-${index}`),
        routingRequestId: `old-request-${index}`,
        destinations: [destination],
      }));
      await open(older);
      await click("Routing receipts");
      expect(container.textContent?.match(/Hide receipts|Routing receipt/g)).toHaveLength(4);
      expect(mocks.loadHistory).not.toHaveBeenCalled();
      const { runId: _runId, terminalStatus: _status, ...accepted } = finished;
      await open([...older, accepted]);
      const { environmentId, threadId } = dispatcher;
      const input = { threadId, throughEntryId: request.id };
      expect(mocks.loadHistory).toHaveBeenCalledExactlyOnceWith({ environmentId, input });
    });

    it.each([
      [{ deliveryDisposition: "destination_unreachable" }, "Start on vps instead"],
      [{ code: "remote_admission_pending" }, "holding this request for review"],
    ])("still shows that a later run could not send %j", async (refusal, offered) => {
      await open([finished]);
      expect(container.textContent).toBe("");
      const output = { structuredContent: refusal, isError: true };
      const turnItems = [{ ...routedItem, runId: later.id, output: output as never }];
      await show({ ...outOfView, turnItems });
      expect(container.textContent).toContain("Dispatcher routing blocked");
      expect(container.textContent).toContain(offered);
      // The original run is loaded to save the notice, which then outlives the refusal in view.
      expect(mocks.loadHistory).toHaveBeenCalledOnce();
      await show({ ...completed, runs: [...completed.runs, later], turnItems });
      await show(outOfView);
      expect(container.textContent).toContain("Dispatcher routing blocked");
    });

    it("keeps a card with an unconfirmed retry or an unsaved result", async () => {
      const messageId = MessageId.make("retry");
      const retry = { ...dispatcher, messageId, routingRequestId: "request-id" };
      await open([{ ...finished, retry }]);
      expect(container.textContent).toContain("Retry delivery is unconfirmed");

      mocks.storageFails = true;
      for (const level of ["warn", "error"] as const) vi.spyOn(console, level).mockReturnValue();
      const turnItems = [{ ...routedItem, runId: later.id }];
      await open([finished], { ...outOfView, turnItems });
      expect(container.textContent).toContain("Could not save dispatcher recovery.");
      await show(outOfView);
      expect(container.textContent).toContain("Could not save dispatcher recovery.");
    });

    it("does not open live subscriptions for retired-scope finished records until receipts are shown", async () => {
      const retiredDay1 = ThreadId.make("retired-dispatcher-day-1");
      const retiredDay2 = ThreadId.make("retired-dispatcher-day-2");
      const retiredRecords: readonly DispatcherRecovery[] = [retiredDay1, retiredDay2].map(
        (threadId, index) => ({
          ...finished,
          threadId,
          messageId: MessageId.make(`retired-msg-${index}`),
          routingRequestId: `retired-req-${index}`,
          runId: RunId.make(`retired-run-${index}`),
          destinations: [destination],
        }),
      );
      await open(retiredRecords);
      expect(mocks.threadSubscriptions).not.toContainEqual(
        expect.objectContaining({ threadId: retiredDay1 }),
      );
      expect(mocks.threadSubscriptions).not.toContainEqual(
        expect.objectContaining({ threadId: retiredDay2 }),
      );
      expect(mocks.threadSubscriptions.every((sub) => sub.threadId === dispatcher.threadId)).toBe(
        true,
      );
      expect(mocks.loadHistory).not.toHaveBeenCalled();

      await click("Routing receipts");
      expect(container.textContent?.match(/Routing receipt/g)).toHaveLength(2);
      await click("Hide receipts");
      expect(container.textContent).toBe("Routing receipts");
    });

    it.each([
      ["failure", { failure: { message: "Provider stopped" } }],
      ["attention", { attention: "held" as const }],
      [
        "retry",
        {
          retry: {
            environmentId: dispatcher.environmentId,
            threadId: ThreadId.make("retired-dispatcher"),
            messageId: MessageId.make("retired-retry"),
            routingRequestId: "retired-request",
          },
        },
      ],
      ["missing runId", { runId: undefined, terminalStatus: undefined }],
    ])("never suppresses a retired-scope record with %s", async (_label, overrides) => {
      const retiredThreadId = ThreadId.make("retired-dispatcher");
      await open([
        {
          ...finished,
          threadId: retiredThreadId,
          messageId: MessageId.make("retired-msg"),
          routingRequestId: "retired-request",
          ...overrides,
        },
      ]);
      expect(mocks.threadSubscriptions).toContainEqual({
        environmentId: dispatcher.environmentId,
        threadId: retiredThreadId,
      });
    });

    it.each([
      [{ deliveryDisposition: "destination_unreachable" }, "Start on vps instead"],
      [{ code: "remote_admission_pending" }, "holding this request for review"],
    ])(
      "keeps an in-window finished record idle until a later run refuses %j",
      async (refusal, offered) => {
        await open([finished], completed);
        // Only DispatcherFailureRecovery itself subscribes to the active receipt thread;
        // the confirmed completed in-window record mounts no DispatcherFailureCard.
        expect(mocks.threadSubscriptions).toEqual([dispatcher]);
        expect(container.textContent).toBe("");

        const output = { structuredContent: refusal, isError: true };
        const turnItems = [{ ...routedItem, runId: later.id, output: output as never }];
        await show({ ...completed, runs: [...completed.runs, later], turnItems });
        expect(container.textContent).toContain("Dispatcher routing blocked");
        expect(container.textContent).toContain(offered);
      },
    );
  });
});

describe("useBoundDispatcherThreadKeys", () => {
  const envId = EnvironmentId.make("vps");
  const initialThreadId = ThreadId.make("dispatcher-1");
  const rotatedThreadId = ThreadId.make("dispatcher-2");
  const initialSlot: DispatcherSlotState = {
    ...mocks.initialSlot,
    binding: {
      ...mocks.initialSlot.binding!,
      threadId: initialThreadId,
      projectId: ProjectId.make("proj"),
    },
  };

  beforeEach(() => {
    mocks.persisted = null;
    mocks.storageFails = false;
    mocks.pushers.clear();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    mount();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    registry.dispose();
    container.remove();
    vi.unstubAllGlobals();
  });

  it("preserves ReadonlySet identity across ready <-> routing flips and recreated environments arrays, and updates on rotation or override", async () => {
    let observedKeys: ReadonlySet<string> | undefined;
    let renders = 0;
    const recordRender = (keys: ReadonlySet<string>) => {
      renders += 1;
      observedKeys = keys;
    };

    function Probe({
      environments,
      onRender,
    }: {
      readonly environments: Parameters<typeof useBoundDispatcherThreadKeys>[0];
      readonly onRender: (keys: ReadonlySet<string>) => void;
    }) {
      onRender(useBoundDispatcherThreadKeys(environments));
      return null;
    }

    await act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <Probe
            environments={[{ environmentId: envId, connectionState: "connected" }]}
            onRender={recordRender}
          />
        </RegistryContext.Provider>,
      );
    });
    await expect.poll(() => observedKeys?.has(scopedThreadKey(envId, initialThreadId))).toBe(true);
    const stableSet = observedKeys!;
    const rendersAfterBind = renders;

    // Status flips ready <-> routing must not re-render or replace the Set reference.
    const push = mocks.pushers.get(envId)!;
    await act(async () => {
      push({ ...initialSlot, revision: 2, status: "routing" });
      push({ ...initialSlot, revision: 3, status: "ready" });
    });
    expect(renders).toBe(rendersAfterBind);
    expect(observedKeys).toBe(stableSet);

    // Passing a freshly allocated environments array with identical bound keys keeps Set identity.
    await act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <Probe
            environments={[{ environmentId: envId, connectionState: "connected" }]}
            onRender={recordRender}
          />
        </RegistryContext.Provider>,
      );
    });
    expect(observedKeys).toBe(stableSet);

    // Rotating the Dispatcher binding updates the Set immediately.
    await act(async () => {
      push({
        ...initialSlot,
        revision: 4,
        binding: { ...initialSlot.binding!, threadId: rotatedThreadId },
      });
    });
    await expect.poll(() => observedKeys?.has(scopedThreadKey(envId, rotatedThreadId))).toBe(true);
    expect(observedKeys).not.toBe(stableSet);
    expect(observedKeys!.has(scopedThreadKey(envId, initialThreadId))).toBe(false);

    // Manual override disables hiding bound Dispatchers.
    await act(async () => {
      await runAtomCommand(registry, saveMobilePreferences, {
        manualThreadOverride: {
          environmentId: envId,
          threadId: "manual",
          enabledAt: "2026-12-25T00:00:00Z",
        },
      });
    });
    expect(observedKeys!.size).toBe(0);
  });

  it("collects active binding, history entries, and previousThreadId fallback keys scoped by host", async () => {
    const miniId = EnvironmentId.make("mini");
    const retiredFromHistory = ThreadId.make("dispatcher-history-1");
    const retiredLegacyPrev = ThreadId.make("dispatcher-legacy-prev");
    registry.set(
      mocks.serverConfigsAtom!,
      new Map([
        [
          envId,
          { environment: { capabilities: { dispatcherSlotVersion: DISPATCHER_SLOT_VERSION } } },
        ],
        [
          miniId,
          { environment: { capabilities: { dispatcherSlotVersion: DISPATCHER_SLOT_VERSION } } },
        ],
      ]),
    );
    let observedKeys: ReadonlySet<string> | undefined;
    const recordKeys = (keys: ReadonlySet<string>) => {
      observedKeys = keys;
    };

    function Probe({
      environments,
      onRender,
    }: {
      readonly environments: Parameters<typeof useBoundDispatcherThreadKeys>[0];
      readonly onRender: (keys: ReadonlySet<string>) => void;
    }) {
      onRender(useBoundDispatcherThreadKeys(environments));
      return null;
    }

    await act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <Probe
            environments={[
              { environmentId: envId, connectionState: "connected" },
              { environmentId: miniId, connectionState: "connected" },
            ]}
            onRender={recordKeys}
          />
        </RegistryContext.Provider>,
      );
    });
    await expect.poll(() => observedKeys?.has(scopedThreadKey(envId, initialThreadId))).toBe(true);

    const pushVps = mocks.pushers.get(envId)!;
    const pushMini = mocks.pushers.get(miniId)!;
    await act(async () => {
      pushVps({
        ...initialSlot,
        revision: 5,
        binding: { ...initialSlot.binding!, threadId: rotatedThreadId },
        previousThreadId: initialThreadId,
        history: [
          {
            threadId: initialThreadId,
            threadCreatedAt: "2026-12-24T00:00:00Z",
            title: "Previous VPS Dispatcher",
          },
          {
            threadId: retiredFromHistory,
            threadCreatedAt: "2026-12-23T00:00:00Z",
            title: "Older VPS Dispatcher",
          },
        ],
      });
      pushMini({
        ...initialSlot,
        revision: 2,
        binding: { ...initialSlot.binding!, threadId: ThreadId.make("mini-active") },
        previousThreadId: retiredLegacyPrev,
      });
    });

    await expect
      .poll(() => observedKeys?.has(scopedThreadKey(envId, retiredFromHistory)))
      .toBe(true);
    expect(observedKeys!.has(scopedThreadKey(envId, rotatedThreadId))).toBe(true);
    expect(observedKeys!.has(scopedThreadKey(envId, initialThreadId))).toBe(true);
    expect(observedKeys!.has(scopedThreadKey(miniId, ThreadId.make("mini-active")))).toBe(true);
    expect(observedKeys!.has(scopedThreadKey(miniId, retiredLegacyPrev))).toBe(true);
    // Host scoping: VPS retired history never hides a thread with the same ID on Mac mini.
    expect(observedKeys!.has(scopedThreadKey(miniId, retiredFromHistory))).toBe(false);
    expect(observedKeys!.has(scopedThreadKey(envId, retiredLegacyPrev))).toBe(false);
  });
});

describe("Dispatcher history presentation and host scoping", () => {
  const laptopId = EnvironmentId.make("laptop-history");
  const miniId = EnvironmentId.make("mini-history");
  const supportedServerConfig = {
    environment: { capabilities: { dispatcherSlotVersion: DISPATCHER_SLOT_VERSION } },
  } as unknown as ServerConfig;

  function buttonByLabel(label: string): HTMLButtonElement | null {
    return container.querySelector(`button[aria-label="${CSS.escape(label)}"]`);
  }

  beforeEach(() => {
    mocks.persisted = null;
    mocks.storageFails = false;
    mocks.pushers.clear();
    mocks.shellTitles.clear();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    mount();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    registry.dispose();
    container.remove();
    vi.unstubAllGlobals();
  });

  it("renders a context-reset divider with one-tap previous session open, expandable list, and empty-thread variant", async () => {
    const opened = vi.fn<(ref: ScopedThreadRef) => void>();
    const sessions: readonly DispatcherHistorySession[] = [
      {
        environmentId: miniId,
        threadId: ThreadId.make("mini-prev-1"),
        title: "Morning planning",
        threadCreatedAt: "2026-12-24T08:00:00Z",
        retiredAt: "2026-12-25T09:00:00Z",
      },
      {
        environmentId: miniId,
        threadId: ThreadId.make("mini-prev-2"),
        title: "Yesterday triage",
        threadCreatedAt: "2026-12-23T08:00:00Z",
        retiredAt: "2026-12-24T08:00:00Z",
      },
    ];

    await act(async () => {
      root.render(<DispatcherHistoryDivider sessions={sessions} onOpenSession={opened} />);
    });

    expect(container.textContent).toContain("Context reset");
    expect(container.textContent).toContain(
      "Earlier messages are from “Morning planning” and are not in active context.",
    );

    await act(async () => buttonByLabel("Open previous session: Morning planning")!.click());
    expect(opened).toHaveBeenCalledExactlyOnceWith({
      environmentId: miniId,
      threadId: ThreadId.make("mini-prev-1"),
    });

    await act(async () => buttonByLabel("Earlier sessions (2)")!.click());
    expect(container.textContent).toContain("Yesterday triage");
    await act(async () =>
      buttonByLabel("Open earlier Dispatcher session: Yesterday triage")!.click(),
    );
    expect(opened).toHaveBeenLastCalledWith({
      environmentId: miniId,
      threadId: ThreadId.make("mini-prev-2"),
    });

    // Empty-thread variant and previousThreadId-only fallback without title.
    const legacyOpened = vi.fn<(ref: ScopedThreadRef) => void>();
    await act(async () => {
      root.render(
        <DispatcherHistoryDivider
          variant="empty"
          sessions={[
            {
              environmentId: laptopId,
              threadId: ThreadId.make("laptop-legacy-prev"),
              title: null,
              threadCreatedAt: null,
              retiredAt: null,
            },
          ]}
          onOpenSession={legacyOpened}
        />,
      );
    });
    expect(container.textContent).toContain("New Dispatcher session");
    expect(container.textContent).toContain(
      "Earlier messages are from the previous Dispatcher session and are not in active context.",
    );
    await act(async () => buttonByLabel("Open previous session")!.click());
    expect(legacyOpened).toHaveBeenCalledExactlyOnceWith({
      environmentId: laptopId,
      threadId: ThreadId.make("laptop-legacy-prev"),
    });

    // Empty sessions renders nothing.
    await act(async () => {
      root.render(<DispatcherHistoryDivider sessions={[]} onOpenSession={vi.fn()} />);
    });
    expect(container.textContent).toBe("");
  });

  it("scopes DispatcherFailoverHosts earlier sessions strictly to the selected host", async () => {
    const opened = vi.fn<(ref: ScopedThreadRef) => void>();
    const vpsId = EnvironmentId.make("vps-empty");
    const laptopHistory = resolveDispatcherHistorySessions(laptopId, {
      ...mocks.initialSlot,
      binding: { ...mocks.initialSlot.binding!, threadId: ThreadId.make("laptop-active") },
      previousThreadId: ThreadId.make("laptop-old-1"),
      history: [
        {
          threadId: ThreadId.make("laptop-old-1"),
          threadCreatedAt: "2026-12-24T10:00:00Z",
          title: "Laptop exclusive session",
          retiredAt: "2026-12-25T09:00:00Z",
        },
      ],
    });
    const miniLegacyHistory = resolveDispatcherHistorySessions(miniId, {
      ...mocks.initialSlot,
      binding: { ...mocks.initialSlot.binding!, threadId: ThreadId.make("mini-active") },
      previousThreadId: ThreadId.make("mini-legacy-prev"),
    });

    await act(async () => {
      root.render(
        <DispatcherFailoverHosts
          hosts={[
            {
              id: miniId,
              label: "Mac mini",
              readiness: "ready",
              threadTitle: "Mini active",
              history: miniLegacyHistory,
            },
            {
              id: laptopId,
              label: "Laptop",
              readiness: "ready",
              threadTitle: "Laptop active",
              history: laptopHistory,
            },
            {
              id: vpsId,
              label: "VPS",
              readiness: "ready",
              threadTitle: "VPS active",
              history: [],
            },
          ]}
          selectedHostId={miniId}
          saving={false}
          onConnect={vi.fn()}
          onOrderChange={vi.fn()}
          onOpenHistoryThread={opened}
        />,
      );
    });

    // Mac mini shows its previousThreadId fallback; Laptop history must never bleed into Mac mini.
    expect(container.textContent).toContain("Previous Dispatcher session");
    expect(container.textContent).not.toContain("Laptop exclusive session");
    await act(async () =>
      buttonByLabel("Open earlier Dispatcher session: Previous Dispatcher session")!.click(),
    );
    expect(opened).toHaveBeenCalledExactlyOnceWith({
      environmentId: miniId,
      threadId: ThreadId.make("mini-legacy-prev"),
    });

    // Switch to Laptop: shows only Laptop's session.
    await act(async () => buttonByLabel("Show earlier sessions on Laptop")!.click());
    expect(container.textContent).toContain("Laptop exclusive session");
    await act(async () =>
      buttonByLabel("Open earlier Dispatcher session: Laptop exclusive session")!.click(),
    );
    expect(opened).toHaveBeenLastCalledWith({
      environmentId: laptopId,
      threadId: ThreadId.make("laptop-old-1"),
    });

    // Switch to VPS (no history): shows empty state without other hosts' entries.
    await act(async () => buttonByLabel("Show earlier sessions on VPS")!.click());
    expect(container.textContent).toContain("No earlier Dispatcher sessions on VPS.");
    expect(container.textContent).not.toContain("Laptop exclusive session");
  });

  it("exposes active Dispatcher history via useActiveDispatcherHistory only for the bound thread on its own host", async () => {
    const miniActive = ThreadId.make("mini-active");
    const miniPrev = ThreadId.make("mini-prev");
    const laptopActive = ThreadId.make("laptop-active");
    const laptopPrev = ThreadId.make("laptop-prev");
    mocks.shellTitles.set(`${miniId}:${miniPrev}`, { title: "Mini shell title" });

    let observed: readonly DispatcherHistorySession[] = [];
    const recordHistory = (sessions: readonly DispatcherHistorySession[]) => {
      observed = sessions;
    };

    function Probe({
      threadRef,
      onRender,
    }: {
      readonly threadRef: ScopedThreadRef;
      readonly onRender: (sessions: readonly DispatcherHistorySession[]) => void;
    }) {
      onRender(useActiveDispatcherHistory(threadRef, supportedServerConfig));
      return null;
    }

    await act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <Probe
            threadRef={{ environmentId: miniId, threadId: miniActive }}
            onRender={recordHistory}
          />
        </RegistryContext.Provider>,
      );
    });
    const pushMini = mocks.pushers.get(miniId)!;
    await act(async () => {
      pushMini({
        ...mocks.initialSlot,
        revision: 3,
        binding: { ...mocks.initialSlot.binding!, threadId: miniActive },
        previousThreadId: miniPrev,
      });
    });

    await expect
      .poll(() => observed)
      .toEqual([
        {
          environmentId: miniId,
          threadId: miniPrev,
          title: "Mini shell title",
          threadCreatedAt: null,
          retiredAt: null,
        },
      ]);

    // Retired thread itself gets no context-reset divider.
    await act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <Probe
            threadRef={{ environmentId: miniId, threadId: miniPrev }}
            onRender={recordHistory}
          />
        </RegistryContext.Provider>,
      );
    });
    expect(observed).toEqual([]);

    // Switching to Laptop's active bound thread only returns Laptop's history.
    await act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <Probe
            threadRef={{ environmentId: laptopId, threadId: laptopActive }}
            onRender={recordHistory}
          />
        </RegistryContext.Provider>,
      );
    });
    const pushLaptop = mocks.pushers.get(laptopId)!;
    await act(async () => {
      pushLaptop({
        ...mocks.initialSlot,
        revision: 4,
        binding: { ...mocks.initialSlot.binding!, threadId: laptopActive },
        previousThreadId: laptopPrev,
        history: [
          {
            threadId: laptopPrev,
            threadCreatedAt: "2026-12-24T08:00:00Z",
            title: "Laptop previous",
          },
        ],
      });
    });
    await expect
      .poll(() => observed)
      .toEqual([
        {
          environmentId: laptopId,
          threadId: laptopPrev,
          title: "Laptop previous",
          threadCreatedAt: "2026-12-24T08:00:00Z",
          retiredAt: null,
        },
      ]);
  });
});

describe("useOrchestratorQueues", () => {
  const envId = EnvironmentId.make("vps");
  const START_MS = Date.parse("2026-12-25T10:00:10.000Z");

  function completedThread(id: string, completedAtMs: number): EnvironmentThreadShell {
    return presentThreadShell(
      envId,
      makeRawThreadShell({
        id: ThreadId.make(id),
        updatedAt: DateTime.makeUnsafe(completedAtMs),
        latestRunId: RunId.make(`run-${id}`),
        latestRunCompletedAt: DateTime.makeUnsafe(completedAtMs),
      }),
    );
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START_MS);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.persisted = null;
    mocks.storageFails = false;
    mocks.savePreferencesJson.mockReset();
    container = document.createElement("div");
    document.body.append(container);
    mount();
    registry.set(mocks.threadsAtom!, []);
    registry.set(mocks.holdingAtom!, false);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    registry.dispose();
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("avoids render-time setState cascades on thread updates and preserves 3-hour expiry and hide pruning", async () => {
    const firstFinishMs = START_MS - FINISHED_WINDOW_MS + 20_000; // expires at +20s
    const secondFinishMs = START_MS - FINISHED_WINDOW_MS + 35_000; // expires at +35s (same minute)
    const first = completedThread("first", firstFinishMs);
    const second = completedThread("second", secondFinishMs);
    const durableHide = orchestratorHideFor("done", first)!;
    if (durableHide.kind !== "done") throw new Error("Expected done hide");

    mocks.persisted = {
      payload: JSON.stringify({ mobileOrchestratorHides: [durableHide] }),
      updatedAt: START_MS,
    };
    registry.set(mocks.threadsAtom!, [first, second]);
    // Pre-hydrate preferences before mounting the hook so initial render observes loaded hides.
    registry.mount(mobilePreferencesAtom);
    await act(async () => {});
    expect(AsyncResult.isSuccess(registry.get(mobilePreferencesAtom))).toBe(true);

    let renders = 0;
    let latestResult: ReturnType<typeof useOrchestratorQueues> | undefined;
    const recordRender = (result: ReturnType<typeof useOrchestratorQueues>) => {
      renders += 1;
      latestResult = result;
    };
    function Probe({
      onRender,
    }: {
      readonly onRender: (result: ReturnType<typeof useOrchestratorQueues>) => void;
    }) {
      onRender(useOrchestratorQueues());
      return null;
    }

    await act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <Probe onRender={recordRender} />
        </RegistryContext.Provider>,
      );
    });
    expect(renders).toBe(1);
    expect(latestResult!.queues.done.visible.map((t) => t.id)).toEqual([second.id]);
    expect(latestResult!.queues.done.hidden.map((t) => t.id)).toEqual([first.id]);

    // Updating threads with a newly completed thread must commit in a single render
    // (no double synchronous setState-during-render cascade) and include it immediately.
    vi.advanceTimersByTime(5_000);
    const fresh = completedThread("fresh", START_MS + 5_000);
    const rendersBeforeUpdate = renders;
    await act(async () => {
      registry.set(mocks.threadsAtom!, [first, second, fresh]);
    });
    expect(renders - rendersBeforeUpdate).toBe(1);
    expect(latestResult!.queues.done.visible.map((t) => t.id)).toEqual([fresh.id, second.id]);
    expect(latestResult!.queues.done.hidden.map((t) => t.id)).toEqual([first.id]);
    expect(mocks.savePreferencesJson).not.toHaveBeenCalled();

    // At +15s more (total +20s from start), `first` hits its 3-hour expiry and its durable hide prunes.
    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });
    expect(latestResult!.queues.done.hidden).toEqual([]);
    expect(latestResult!.queues.done.visible.map((t) => t.id)).toEqual([fresh.id, second.id]);
    expect(mocks.savePreferencesJson).toHaveBeenCalledOnce();

    // At +15s more (still within the same minute!), `second` hits its 3-hour expiry too.
    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });
    expect(latestResult!.queues.done.visible.map((t) => t.id)).toEqual([fresh.id]);
  });
});
