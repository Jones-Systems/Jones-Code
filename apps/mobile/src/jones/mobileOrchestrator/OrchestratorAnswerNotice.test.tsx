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
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { themeColorContrastRatio } from "../../lib/mobileTheme";
import type { ThreadSwipeable } from "../../features/home/thread-swipe-actions";
import type { StoredPreferencesJson } from "../../persistence/mobile-database";
import { orchestrationEnvironment } from "../../state/orchestration";
import { makeRawThreadShell } from "../../test-fixtures";
import { answerNoticeKey, type AnswerRecord } from "./answerNotices";
import { DispatcherReceipt } from "./DispatcherReceipt";
import { orchestratorRequest } from "./draft";
import { OrchestratorAnswerNotice } from "./OrchestratorAnswerNotice";
import { recentOrchestratorReceipt } from "./receipts";
import { useOrchestratorAnswers } from "./useOrchestratorAnswers";

const mocks = vi.hoisted(() => ({
  persisted: null as StoredPreferencesJson | null,
  baseFontSize: 16,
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
  Button: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button aria-label={label} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/Notice", () => ({
  Notice: ({ message }: { message: string }) => <div role="status">{message}</div>,
}));
vi.mock("../../lib/copyTextWithHaptic", () => ({ tryCopyTextWithHaptic: vi.fn() }));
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
      {children(mocks.swipeClosed)}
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
          receipt={receipt}
          answered={saved().some(
            (record) =>
              record.kind !== "request" &&
              answerNoticeKey(record) ===
                answerNoticeKey({ ...dispatcher, requestId: receipt.requestId }),
          )}
          projection={detail}
          onOpenDispatcher={() => {}}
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
    const subject = answer?.firstElementChild?.textContent;
    expect(subject).toMatch(/^#[A-F0-9]{4} · Find the full build results/);
    expect((answer?.parentElement as HTMLElement | null)?.style.borderLeftColor).toBeTruthy();
    expect(container.querySelector('[aria-label="Dispatcher sent"]')).toBeNull();

    await click("Open the full answer");
    const sheet = container.querySelector('[role="dialog"]')!;
    const scroll = sheet.querySelector("[data-scroll-content]")!;
    const title = sheet.querySelector<HTMLElement>('[data-role="header"]');
    expect(title?.style.fontSize).toBe("21px");
    expect(sheet.querySelector('[role="tablist"], [role="tab"]')).toBeNull();
    expect(scroll.querySelector("pre")?.textContent).toBe(markdown);
    expect(scroll.textContent).toContain("Verified routing");
    expect(scroll.querySelector('[aria-label="Open routed thread research"]')).not.toBeNull();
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

  it("opens a confirmed sent notification with the exact original text and a verified scoped link", async () => {
    projection = {
      ...completed,
      messages: [request, { ...response, text: markdown }],
      turnItems: [routedItem],
    };
    await renderStatus();
    expect(container.textContent).not.toContain(sentMessage);
    const sentLabel = container.querySelector<HTMLElement>(
      '[aria-label="Dispatcher sent"] span[data-foreground]',
    );
    const color = sentLabel?.dataset.foreground ?? "";
    expect(themeColorContrastRatio(color, "#101010")).toBeGreaterThanOrEqual(4.5);
    await click("Dispatcher sent");
    const sheet = container.querySelector('[role="dialog"][data-presentation="fullScreen"]');
    expect(
      [...sheet!.querySelectorAll("span")].some((node) => node.textContent === sentMessage),
    ).toBe(true);
    expect(sheet!.querySelector("pre")?.textContent).toContain("Request ID request");
    expect(sheet!.querySelector("pre")?.textContent).toContain("report");
    expect(sheet!.querySelector("pre")?.textContent).toContain("Verified routing");
    expect(sheet!.querySelector("pre")?.textContent).toContain(markdown);
    await click("Open routed thread research");
    expect(mocks.openThread).toHaveBeenCalledExactlyOnceWith(destination);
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
    expect(container.querySelectorAll('[aria-label="Dispatcher sent"]')).toHaveLength(1);
    expect(container.textContent).not.toContain("Dispatcher failure");
    await renderStatus(adjacent.id);
    expect(container.querySelector('[aria-label="Dispatcher sent"]')).toBeNull();
  });

  it("shows the send only for the request named by its operation after a steer", async () => {
    projection = steeredProjection;
    await renderStatus(steered.id);
    expect(container.textContent).not.toContain("Dispatcher sent");
    expect(container.textContent).not.toContain("Cancelled before start");
    await renderStatus(request.id);
    expect(container.textContent).toContain("Dispatcher sent");
    await click("Dispatcher sent");
    await click("Open routed thread research");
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
    expect(container.textContent).not.toContain("Dispatcher sent");
    expect(turnItem).toHaveBeenCalledWith({
      environmentId: dispatcher.environmentId,
      input: expect.objectContaining({ threadId: dispatcher.threadId, itemId: routedItem.id }),
    });
    await act(async () => registry.set(detail, AsyncResult.success({ item: routedItem })));
    expect(container.textContent).not.toContain("Dispatcher sent");
    await act(async () =>
      registry.set(
        detail,
        AsyncResult.success({
          item: { ...routedItem, input: { ...destination, clientRequestId: "steered-id:send" } },
        }),
      ),
    );
    expect(container.textContent).toContain("Dispatcher sent");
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
    expect(container.textContent).not.toContain("Dispatcher sent");
    expect(container.textContent).not.toContain("Open routed thread");
  });

  it("shows one answer card and dismiss action after refresh and replay", async () => {
    projection = { ...completed, messages: [request], turnItems: [routedItem] };
    await renderStatus();
    expect(container.querySelectorAll('[aria-label="Dispatcher sent"]')).toHaveLength(1);
    projection = { ...completed, turnItems: [routedItem] };
    const expectOneAnswer = () => {
      expect(container.querySelectorAll('[aria-label="Open the full answer"]')).toHaveLength(1);
      expect(container.querySelectorAll('[aria-label="Dismiss answer"]')).toHaveLength(1);
      expect(container.textContent).toContain("Tests passed.");
      expect(container.textContent).not.toContain("Dispatcher answer");
      expect(container.textContent).not.toContain("Dispatcher sent");
    };
    await renderStatus();
    expectOneAnswer();
    await renderStatus();
    expectOneAnswer();
    await restart();
    expectOneAnswer();
    await click("Open the full answer");
    expect(container.querySelector('[role="dialog"] pre')?.textContent).toBe(markdown);
    await click("Open routed thread research");
    expect(mocks.openThread).toHaveBeenCalledExactlyOnceWith(destination);
    await click("Open the full answer");
    await click("Reply");
    await act(async () => mocks.dismissSheet?.());
    expect(mocks.reply).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ...dispatcher, requestId: "request-id" }),
    );
  });

  it("shows deferred routing in the answer sheet only after verifying its request ID", async () => {
    const detail = Atom.make<AsyncResult.AsyncResult<{ item: RoutingItem }>>(AsyncResult.initial());
    vi.spyOn(orchestrationEnvironment, "turnItem").mockReturnValue(detail);
    projection = {
      ...completed,
      turnItems: [
        {
          ...routedItem,
          input: { truncated: true, summary: "Long message" },
          output: compactDynamicToolOutput(routedItem.output),
          outputOmitted: true,
        },
      ],
    };
    await renderStatus();
    await click("Open the full answer");
    const sheet = container.querySelector('[role="dialog"]');
    expect(sheet?.textContent).not.toContain("Verified routing");
    await act(async () =>
      registry.set(
        detail,
        AsyncResult.success({
          item: { ...routedItem, input: { ...destination, clientRequestId: "other-request:send" } },
        }),
      ),
    );
    expect(sheet?.textContent).not.toContain("Verified routing");
    await act(async () => registry.set(detail, AsyncResult.success({ item: routedItem })));
    expect(sheet?.textContent).toContain("Verified routing");
    await click("Open routed thread research");
    expect(mocks.openThread).toHaveBeenCalledExactlyOnceWith(destination);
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
    expect(container.textContent).not.toContain("Dispatcher sent");
    expect(container.querySelectorAll('[aria-label="Open the full answer"]')).toHaveLength(1);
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

  it.each(["Dismiss answer", "Full left swipe: Dismiss answer"])(
    "persists dismissal via %s and suppresses the direct fallback on replay",
    async (label) => {
      projection = { ...completed, turnItems: [routedItem] };
      await renderStatus();
      await click("Partial left swipe: Dismiss answer");
      await click("Cancelled left swipe: Dismiss answer");
      expect(container.querySelector('[aria-label="Dismiss answer"]')?.className).toContain(
        "min-h-11 min-w-11",
      );
      expect(container.textContent).toContain("Answer · VPS dispatcher");
      await click(label);
      expect(container.textContent).not.toContain("Answer · VPS dispatcher");
      expect(saved()).toEqual([
        expect.objectContaining({ kind: "dismissed", requestId: "request-id", direct: true }),
      ]);
      await restart();
      expect(container.textContent).not.toContain("Answer · VPS dispatcher");
      expect(container.textContent).not.toContain(unconfirmed);
      expect(container.textContent).not.toContain("Dispatcher sent");
    },
  );
});
