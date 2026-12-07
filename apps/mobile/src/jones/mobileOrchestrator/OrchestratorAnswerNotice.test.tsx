import { RegistryContext } from "@effect/atom-react";
import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
  type ChatAttachment,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { ThreadSwipeable } from "../../features/home/thread-swipe-actions";
import type { StoredPreferencesJson } from "../../persistence/mobile-database";
import { orchestrationEnvironment } from "../../state/orchestration";
import { makeRawThreadShell } from "../../test-fixtures";
import { answerNoticeKey, type AnswerRecord } from "./answerNotices";
import { DispatcherReceipt } from "./DispatcherReceipt";
import { orchestratorRequest } from "./draft";
import { OrchestratorAnswerNotice } from "./OrchestratorAnswerNotice";
import type { OrchestratorMatchingVariant } from "./requestIdentity";
import { useOrchestratorAnswers } from "./useOrchestratorAnswers";

const mocks = vi.hoisted(() => ({
  persisted: null as StoredPreferencesJson | null,
  openThread: vi.fn(),
  resolveThreadLink: vi.fn(),
  openWeb: vi.fn(),
  swipeClosed: vi.fn(),
  reply: vi.fn(),
  dismissSheet: undefined as (() => void) | undefined,
}));

function Host({ children }: { children?: ReactNode }) {
  return <div>{children}</div>;
}

vi.mock("react-native", () => ({
  Keyboard: { dismiss: vi.fn() },
  Platform: { OS: "ios" },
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
  View: Host,
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
    accessibilityHint,
    accessibilityRole,
    accessibilityState,
  }: {
    children: ReactNode;
    onPress: () => void;
    accessibilityLabel?: string;
    accessibilityHint?: string;
    accessibilityRole?: string;
    accessibilityState?: { expanded?: boolean; selected?: boolean };
  }) => (
    <button
      role={accessibilityRole}
      aria-label={accessibilityLabel ?? accessibilityHint}
      aria-expanded={accessibilityState?.expanded}
      aria-selected={accessibilityState?.selected}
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
    accessibilityRole,
  }: {
    children: ReactNode;
    numberOfLines?: number;
    accessibilityRole?: string;
  }) => (
    <span data-number-of-lines={numberOfLines} data-role={accessibilityRole}>
      {children}
    </span>
  ),
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button aria-label={label} onClick={onPress}>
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
vi.mock("../../features/files/FileMarkdownPreview", () => ({
  useMarkdownPreviewStyles: () => ({ nativeTextStyle: {} }),
}));
vi.mock("../../features/home/thread-swipe-actions", () => ({
  ThreadSwipeable: ({
    children,
    fullSwipeAction,
    onDelete,
    primaryAction,
  }: ComponentProps<typeof ThreadSwipeable>) => (
    <div>
      {children(mocks.swipeClosed)}
      <button
        aria-label="Simulate full swipe"
        onClick={fullSwipeAction === "primary" ? primaryAction.onPress : onDelete}
      />
    </div>
  ),
}));
vi.mock("../../features/threads/useOpenThreadLink", () => ({
  useOpenThreadLink: () => mocks.openThread,
}));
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
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: { get: vi.fn() } }));
vi.mock("../../state/entities", () => ({
  resolveThreadLink: mocks.resolveThreadLink,
  useThreadShell: () => null,
}));
vi.mock("../../state/orchestration", () => ({ orchestrationEnvironment: { turnItem: vi.fn() } }));
vi.mock("../../state/threads", () => ({
  useEnvironmentThread: () => ({ data: Option.some(projection) }),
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
  attachments: [] as readonly ChatAttachment[],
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
  variant,
  canReadOriginal,
}: {
  latestSubmitted: MessageId;
  variant: OrchestratorMatchingVariant;
  canReadOriginal: boolean;
}) {
  const { notices, dismiss } = useOrchestratorAnswers(dispatcher);
  return (
    <>
      {notices.map((answer) => (
        <OrchestratorAnswerNotice
          key={answerNoticeKey(answer)}
          answer={answer}
          variant={variant}
          canReadOriginal={canReadOriginal}
          replyEnabled
          onReply={mocks.reply}
          onDismiss={() => dismiss(answer)}
        />
      ))}
      <DispatcherReceipt
        thread={thread}
        latestSubmitted={latestSubmitted}
        variant={variant}
        canReadOriginal={canReadOriginal}
        onOpenDispatcher={() => {}}
      />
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

async function renderStatus(
  latestSubmitted = request.id,
  variant: OrchestratorMatchingVariant = "inline",
  canReadOriginal = true,
) {
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={registry}>
        <Status
          latestSubmitted={latestSubmitted}
          variant={variant}
          canReadOriginal={canReadOriginal}
        />
      </RegistryContext.Provider>,
    ),
  );
}

async function restart() {
  await act(async () => root.unmount());
  registry.dispose();
  mount();
  await renderStatus();
}

async function click(label: string) {
  const button = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  expect(button).not.toBeNull();
  await act(async () => button!.click());
}

function expectSentMessage(expanded: boolean) {
  const toggle = container.querySelector<HTMLButtonElement>('button[role="button"][aria-expanded]');
  expect(toggle).not.toBeNull();
  expect(toggle!.getAttribute("aria-expanded")).toBe(String(expanded));
  const body = toggle!.querySelector("span");
  expect(body?.textContent).toBe(sentMessage);
  expect(body?.getAttribute("data-number-of-lines")).toBe(expanded ? null : "2");
  return toggle!;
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

  it("expands the original multiline sent message in place and collapses it on the next tap", async () => {
    await renderStatus();
    await act(async () => expectSentMessage(false).click());
    await act(async () => expectSentMessage(true).click());
    expectSentMessage(false);
    expect(mocks.openThread).not.toHaveBeenCalled();
  });

  it("pairs both Version A cards and expands the full original beneath the Markdown answer", async () => {
    await renderStatus();
    const answer = container.querySelector('[aria-label="Open the full answer"]');
    const receipt = container.querySelector('[aria-label="Dispatcher finished"]');
    const cue = answer?.textContent?.match(
      /^#[A-F0-9]{4} · Find the full build results[^#]+?…/,
    )?.[0];
    expect(cue).toBeDefined();
    expect(answer?.textContent).toContain(`${cue}Answer · VPS dispatcher`);
    expect(receipt?.textContent).toBe(`${cue}Dispatcher finished`);
    await click("Open the full answer");
    const scroll = container.querySelector('[role="dialog"] [data-scroll-content]');
    expect(scroll?.querySelector("pre")?.textContent).toBe(markdown);
    expect(scroll?.textContent).not.toContain(sentMessage);
    await click("Original request");
    expect(scroll?.textContent).toContain(sentMessage);
    expect(scroll?.textContent?.indexOf(markdown)).toBeLessThan(
      scroll?.textContent?.indexOf(sentMessage) ?? 0,
    );
    await click("Original request");
    expect(scroll?.textContent).not.toContain(sentMessage);
  });

  it("pairs status-first Version B cards and switches tabs while keeping Reply available", async () => {
    await renderStatus(request.id, "tabs");
    const answer = container.querySelector('[aria-label="Open the full answer"]');
    const receipt = container.querySelector('[aria-label="Dispatcher finished"]');
    const cue = answer?.textContent?.match(
      /#[A-F0-9]{4} · Find the full build results[^#]+?…/,
    )?.[0];
    expect(cue).toBeDefined();
    expect(answer?.textContent).toContain(`Answer · VPS dispatcher${cue}`);
    expect(receipt?.textContent).toBe(`Dispatcher finished${cue}`);
    await click("Open the full answer");
    const sheet = container.querySelector('[role="dialog"]');
    expect(sheet?.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Answer");
    expect(sheet?.querySelector("pre")?.textContent).toBe(markdown);
    await click("Original request");
    expect(sheet?.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(
      "Original request",
    );
    expect(sheet?.textContent).toContain(sentMessage);
    expect(sheet?.querySelector("pre")).toBeNull();
    await click("Answer");
    expect(sheet?.textContent).not.toContain(sentMessage);
    expect(sheet?.querySelector("pre")?.textContent).toBe(markdown);
    await click("Original request");
    await click("Reply");
    await act(async () => mocks.dismissSheet?.());
    expect(mocks.reply).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ...dispatcher, requestId: "request-id", matchingVariant: "tabs" }),
    );
  });

  it.each(["inline", "tabs"] as const)(
    "reports inaccessible originals in %s and dismisses the cards independently",
    async (variant) => {
      await renderStatus(request.id, variant, false);
      await click("Open the full answer");
      await click("Original request");
      expect(container.querySelector('[role="dialog"]')?.textContent).toContain(
        "Original request unavailable.",
      );
      expect(container.textContent).not.toContain(sentMessage);
      await click("Close");
      await click("Dismiss dispatcher receipt");
      expect(container.textContent).not.toContain("Dispatcher finished");
      expect(container.textContent).toContain("Answer · VPS dispatcher");
      await click("Dismiss answer");
      expect(saved()).toContainEqual(
        expect.objectContaining({ kind: "dismissed", sourceMessageId: request.id }),
      );
    },
  );

  it("keeps the same message expanded through status and routing updates and collapses a new request", async () => {
    projection = { ...completed, runs: [], messages: [request] };
    await renderStatus();
    expect(container.textContent).toContain("Delivered to dispatcher");
    await act(async () => expectSentMessage(false).click());

    projection = { ...projection, runs: [{ ...completed.runs[0]!, status: "running" }] };
    await renderStatus();
    expect(container.textContent).toContain("Dispatcher is working");
    expectSentMessage(true);

    projection = { ...completed, turnItems: [routedItem] };
    await renderStatus();
    expect(container.textContent).toContain("Dispatcher sent");
    expectSentMessage(true);
    expect(mocks.openThread).not.toHaveBeenCalled();
    await click("Open routed thread");
    expect(mocks.openThread).toHaveBeenCalledExactlyOnceWith(destination);
    expectSentMessage(true);

    const next = {
      ...request,
      id: MessageId.make("next-message"),
      runId: RunId.make("next-run"),
      text: orchestratorRequest(sentMessage, "next-request"),
    };
    projection = { ...projection, messages: [...projection.messages, next] };
    await renderStatus(next.id);
    expectSentMessage(false);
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

  it("shows the single confirmed send for both requests after a queued request steers the run", async () => {
    projection = steeredProjection;
    for (const messageId of [steered.id, request.id]) {
      await renderStatus(messageId);
      expect(container.textContent).toContain("Dispatcher sent");
      expect(container.textContent).not.toContain(unconfirmed);
      expect(container.textContent).not.toContain("Cancelled before start");
      await click("Open routed thread");
      expect(mocks.openThread).toHaveBeenLastCalledWith(destination);
    }
    expect(mocks.openThread).toHaveBeenCalledTimes(2);
  });

  it("promotes a steered receipt to sent when full work-log detail confirms the destination", async () => {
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
    expect(container.textContent).toContain("Dispatcher finished");
    expect(container.textContent).toContain(unconfirmed);
    expect(turnItem).toHaveBeenCalledWith({
      environmentId: dispatcher.environmentId,
      input: expect.objectContaining({ threadId: dispatcher.threadId, itemId: routedItem.id }),
    });
    await act(async () => registry.set(detail, AsyncResult.success({ item: routedItem })));
    expect(container.textContent).toContain("Dispatcher sent");
    expect(container.textContent).not.toContain(unconfirmed);
    await click("Open routed thread");
    expect(mocks.openThread).toHaveBeenCalledExactlyOnceWith(destination);
  });

  it.each([
    ["the send predates the steer", [{ ...routedItem, startedAt: at }]],
    [
      "the run has another send",
      [routedItem, { ...routedItem, id: TurnItemId.make("another-send") }],
    ],
    ["the send was held", [{ ...routedItem, output: { code: "remote_admission_pending" } }]],
  ])("leaves the steered destination unconfirmed when %s", async (_reason, turnItems) => {
    projection = { ...steeredProjection, turnItems };
    await renderStatus(steered.id);
    expect(container.textContent).toContain("Dispatcher finished");
    expect(container.textContent).not.toContain("Dispatcher sent");
    expect(container.textContent).not.toContain("Open routed thread");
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
    expect(container.textContent).toContain("Dispatcher finished");
    expect(container.textContent).not.toContain("Dispatcher sent");
    expect(container.textContent).not.toContain("Open routed thread");
  });

  it("shows the fallback for an unanswered request and removes it after a direct answer", async () => {
    projection = { ...completed, messages: [request] };
    await renderStatus();
    expect(container.textContent).toContain(unconfirmed);
    expect(container.textContent).toContain("Dispatcher finished");
    expect(container.textContent).not.toContain("Dispatcher sent");
    projection = completed;
    await renderStatus();
    expect(container.textContent).toContain("Answer · VPS dispatcher");
    expect(container.textContent).toContain("Dispatcher finished");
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
    expect(container.textContent).toContain(unconfirmed);
    expect(saved()).toContainEqual(expect.objectContaining({ kind: "answer", direct: false }));
    await click("Open the full answer");
    expect(container.querySelector('[data-role="header"]')?.textContent).toBe("Research thread");
    await click("Reply");
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(mocks.reply).not.toHaveBeenCalled();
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

  it.each(["Dismiss answer", "Simulate full swipe"])(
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
});
