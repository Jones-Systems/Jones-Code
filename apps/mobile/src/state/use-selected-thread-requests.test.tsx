/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import {
  declinePendingApprovals,
  makeThreadRequestsResolvedAnnouncer,
  sendApprovalFeedback,
  type PendingThreadRequests,
} from "@t3tools/client-runtime/state/thread-requests";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
  v2Now,
  v2Projection,
} from "../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures";

const services = vi.hoisted(() => ({
  answer: vi.fn(),
  dismiss: vi.fn(),
  approve: vi.fn(),
  enqueue: vi.fn(async () => undefined),
  thread: { environmentId: "env", id: "thread" },
  pending: null as PendingThreadRequests | null,
  projection: null as OrchestrationV2ThreadProjection | null,
  chat: "",
}));

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("expo-crypto", () => ({ randomUUID: () => "uuid" }));
vi.mock("./entities", () => ({
  useServerConfigs: () => new Map(),
  useEnvironmentServerConfig: () => null,
}));
vi.mock("./orchestration", () => ({ orchestrationEnvironment: {} }));
vi.mock("./query", () => ({ useEnvironmentQuery: () => ({ data: undefined }) }));
vi.mock("./session", () => ({ readEnvironmentScope: () => true }));
vi.mock("./use-thread-selection", () => ({
  useThreadSelection: () => ({
    selectedThread: {
      ...services.thread,
      projectId: v2Projection.thread.projectId,
      lineage: v2Projection.thread.lineage,
      modelSelection: v2Projection.thread.modelSelection,
      runtimeMode: "full-access",
    },
    selectedThreadCreation: null,
    selectedThreadDetailRef: services.thread,
    selectedEnvironmentRuntime: {
      connectionState: "connected",
      serverConfig: {
        providers: [{ instanceId: "codex", driver: "codex", enabled: true }],
        environment: { capabilities: {} },
      },
    },
  }),
}));
vi.mock("./use-thread-detail", () => ({
  useSelectedThreadPendingRequests: () => services.pending,
  useSelectedThreadProjection: () =>
    services.projection === null ? null : { projection: services.projection },
  useSelectedThreadOutline: () =>
    services.projection === null ? null : { projection: services.projection },
  useQuietThreadStructure: (ref: unknown) =>
    ref === null || services.projection === null ? null : { projection: services.projection },
  useQuietVisibleTurnItems: () => [],
  useThreadStructureValue: <A,>(ref: unknown, select: (structure: unknown) => A) =>
    select(ref === null ? null : services.projection),
  useQuietVisibleTurnItemsValue: <A,>(_ref: unknown, select: (rows: ReadonlyArray<never>) => A) =>
    select([]),
}));
vi.mock("./use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
vi.mock("./threads", async () => {
  const { Atom } = await import("effect/reactivity");
  const queue = Atom.make({ canPromoteToSteer: true });
  const sequence = Atom.make(0);
  return {
    environmentThreadDetails: {
      queueWorkflowAtom: () => queue,
      sequenceAtom: () => sequence,
    },
    threadEnvironment: {
      respondToApproval: services.approve,
      respondToUserInput: services.answer,
      dismissUserInput: services.dismiss,
    },
  };
});
vi.mock("./composer-attachment-uploads", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    composerAttachmentUploadsAtom: Atom.make({}),
    composerAttachmentUploadBlockReason: () => null,
    composerAttachmentsStillUploading: () => false,
  };
});
vi.mock("./use-composer-drafts", async () => {
  const { Atom } = await import("effect/reactivity");
  const { appAtomRegistry } = await import("./atom-registry");
  const drafts = Atom.make<Record<string, { text: string; attachments: never[] }>>({});
  const snapshot = () => ({ text: services.chat, attachments: [] });
  return {
    composerDraftsAtom: drafts,
    composerDraftsLoadedAtom: Atom.make(false).pipe(Atom.keepAlive),
    composerContextImportsAtom: Atom.make({}),
    questionAttachmentDraftsAtom: () => drafts,
    useComposerDraft: snapshot,
    useComposerDraftSettings: snapshot,
    getComposerDraftSnapshot: snapshot,
    clearComposerDraft: vi.fn(),
    clearComposerDraftContent: vi.fn(() => {
      services.chat = "";
    }),
    consumeSubmittedComposerModelPick: vi.fn(),
    flushComposerDrafts: vi.fn(async () => undefined),
    scheduleUnusedComposerAttachmentCleanup: vi.fn(),
    setComposerDraftText: (key: string, text: string) => {
      if (key.includes(":question-"))
        appAtomRegistry.update(drafts, (all) => ({ ...all, [key]: { text, attachments: [] } }));
      else services.chat = text;
    },
    isFreshSessionPending: () => false,
  };
});
vi.mock("./use-thread-outbox", async () => {
  const { Atom } = await import("effect/reactivity");
  return { dispatchingQueuedMessageIdsAtom: Atom.make({}), useThreadOutboxMessages: () => ({}) };
});
vi.mock("./thread-outbox", () => ({ enqueueThreadOutboxMessage: services.enqueue }));
vi.mock("../jones/outboxDurability/draftHandoff", () => ({
  queueThreadDraft: (_draftKey: string, message: unknown) => {
    services.chat = "";
    return Reflect.apply(services.enqueue, undefined, [message]);
  },
}));
vi.mock("./queued-run-edit", () => ({
  useQueuedRunEdit: () => null,
  getQueuedRunEdit: () => null,
}));
vi.mock("./preferences", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  return {
    mobilePreferencesAtom: Atom.make(AsyncResult.success({ defaultFollowUpBehavior: "steer" })),
  };
});
vi.mock("./use-remote-environment-registry", () => ({ setPendingConnectionError: vi.fn() }));
vi.mock("./use-composer-attachment-actions", () => ({ useComposerAttachmentActions: () => ({}) }));
vi.mock("../lib/attachmentUpload", () => ({ prepareTurnAttachments: vi.fn() }));
vi.mock("../lib/composerAttachmentPreviewRetention", () => ({}));
vi.mock("../lib/clock", () => ({ useNowMinuteMs: () => 0 }));
vi.mock("../jones/importedHistory/runtime", () => ({ mobileImportedHistoryCommands: {} }));

import { appAtomRegistry } from "./atom-registry";
import { useSelectedThreadRequests } from "./use-selected-thread-requests";
import { useThreadComposerState } from "./use-thread-composer-state";
import { resolveComposerSendPresentation } from "../features/threads/composerSendPresentation";
import { approvalRedirectTarget } from "../jones/questionAnswer/composerDispatch";

const question = {
  id: "choice",
  header: "Choice",
  question: "Pick a language",
  options: [
    { label: "TypeScript", description: "Use typed JavaScript" },
    { label: "JavaScript", description: "Use plain JavaScript" },
  ],
  multiSelect: true,
} as const;
const request = (id: string) => ({
  requestId: RuntimeRequestId.make(id),
  createdAt: "2026-11-29T00:00:00.000Z",
  responseCapability: "live" as const,
  dismissible: true,
  questions: [question],
});
const first = request("first");
const middle = request("middle");
const last = request("last");

let fixtureNumber = 0;

function renderRequests(...inputs: PendingThreadRequests["userInputs"]) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const originalThread = { environmentId: "env", id: `fixture-${++fixtureNumber}` };
  services.thread = originalThread;
  services.projection = null;
  services.pending = { approvals: [], userInputs: inputs };
  services.answer.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  services.dismiss.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  services.approve.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  services.enqueue.mockClear();
  let current: ReturnType<typeof useSelectedThreadRequests>;
  const element = document.createElement("div");
  const root = createRoot(element);
  function Probe() {
    current = useSelectedThreadRequests();
    return null;
  }
  const render = (child = <Probe />) => {
    act(() => root.render(<RegistryContext value={appAtomRegistry}>{child}</RegistryContext>));
  };
  render();
  return {
    element,
    render,
    get requests() {
      return current!;
    },
    update(next: PendingThreadRequests | null, thread = originalThread) {
      services.pending = next;
      services.thread = thread;
      render();
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
    },
  };
}

it("keeps typed text and choices scoped to a request and selection to its environment and thread", () => {
  using screen = renderRequests(first, middle);
  const original = services.thread;
  const requestId = first.requestId;
  expect(screen.requests.activePendingUserInput?.requestId).toBe(requestId);
  act(() => screen.requests.onSelectUserInputOption(requestId, question, "TypeScript"));
  act(() => screen.requests.userInputPager?.selectNext?.());
  expect(screen.requests.activePendingUserInput?.requestId).toBe(middle.requestId);
  expect(screen.requests.activePendingUserInputDrafts[question.id]).not.toHaveProperty(
    "customAnswer",
  );
  act(() =>
    screen.requests.onChangeUserInputCustomAnswer(middle.requestId, question.id, "Keep my notes"),
  );
  const projection = services.pending;
  screen.update(projection, { ...original, environmentId: "other-env" });
  expect(screen.requests.activePendingUserInput?.requestId).toBe(first.requestId);
  screen.update(projection, { ...original, id: "other-thread" });
  expect(screen.requests.activePendingUserInput?.requestId).toBe(first.requestId);
  screen.update(null);
  screen.update(projection);
  expect(screen.requests.activePendingUserInput?.requestId).toBe(middle.requestId);
  expect(screen.requests.activePendingUserInputDrafts[question.id]?.customAnswer).toBe(
    "Keep my notes",
  );
  act(() => screen.requests.userInputPager?.selectPrevious?.());
  expect(screen.requests.activePendingUserInputDrafts[question.id]?.selectedOptionValues).toEqual([
    "TypeScript",
  ]);
  act(() => screen.requests.userInputPager?.selectNext?.());
  expect(screen.requests.activePendingUserInputDrafts[question.id]?.customAnswer).toBe(
    "Keep my notes",
  );
});

it.each([
  { outcome: "left there", option: null, reopened: "Keep my notes" },
  { outcome: "replaced by an option", option: "TypeScript", reopened: undefined },
])("reopens the app with a typed answer that was $outcome", async ({ option, reopened }) => {
  const { composerDraftsAtom } = await import("./use-composer-drafts");
  using closed = renderRequests(first);
  act(() =>
    closed.requests.onChangeUserInputCustomAnswer(first.requestId, question.id, "Keep my notes"),
  );
  if (option) {
    act(() => void closed.requests.onSelectUserInputOption(first.requestId, question, option));
  }
  const saved = appAtomRegistry.get(composerDraftsAtom);

  // Only the saved drafts outlive the app.
  vi.resetModules();
  const { appAtomRegistry: registry } = await import("./atom-registry");
  const drafts = await import("./use-composer-drafts");
  const { useSelectedThreadRequests: useReopenedRequests } =
    await import("./use-selected-thread-requests");
  registry.set(drafts.composerDraftsAtom, saved);
  registry.set(drafts.composerDraftsLoadedAtom, true);
  let answer: string | undefined;
  function Reopened() {
    answer = useReopenedRequests().activePendingUserInputDrafts[question.id]?.customAnswer;
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() =>
    root.render(
      <RegistryContext value={registry}>
        <Reopened />
      </RegistryContext>,
    ),
  );
  expect(answer).toBe(reopened);
  act(() => root.unmount());
});

it("selects the next surviving request after remote resolution and goes back when the last resolves", () => {
  using screen = renderRequests(first, middle, last);
  act(() => screen.requests.userInputPager?.selectNext?.());
  screen.update({ approvals: [], userInputs: [first, last] });
  expect(screen.requests.activePendingUserInput?.requestId).toBe(last.requestId);
  expect(screen.requests.userInputPager?.selectNext).toBeUndefined();
  screen.update({ approvals: [], userInputs: [first] });
  expect(screen.requests.activePendingUserInput?.requestId).toBe(first.requestId);
  expect(screen.requests.userInputPager).toBeNull();
  screen.update({ approvals: [], userInputs: [] });
  expect(screen.requests.activePendingUserInput).toBeNull();
});

it.each(["submit", "dismiss"] as const)(
  "isolates a late %s while the next request is also in flight",
  async (kind) => {
    using screen = renderRequests(first, middle);
    const late = Promise.withResolvers<unknown>();
    const other = Promise.withResolvers<unknown>();
    const command = kind === "submit" ? services.answer : services.dismiss;
    command.mockReturnValueOnce(late.promise).mockReturnValueOnce(other.promise);

    act(() => screen.requests.onSelectUserInputOption(first.requestId, question, "TypeScript"));
    let firstResponse: Promise<unknown>;
    act(() => {
      firstResponse =
        kind === "submit"
          ? screen.requests.onSubmitUserInput(first.requestId)
          : screen.requests.onDismissUserInput(first.requestId);
    });
    expect(screen.requests.respondingUserInputId).toBe(first.requestId);
    await act(async () => {
      // A second action on this request cannot race its first response.
      await screen.requests.onSubmitUserInput(first.requestId);
      await screen.requests.onDismissUserInput(first.requestId);
    });
    expect(services.answer.mock.calls.length + services.dismiss.mock.calls.length).toBe(1);
    act(() => screen.requests.userInputPager?.selectNext?.());
    expect(screen.requests.respondingUserInputId).toBeNull();
    await act(async () => {
      await screen.requests.onSubmitUserInput(first.requestId);
      await screen.requests.onDismissUserInput(first.requestId);
    });
    expect(services.answer.mock.calls.length + services.dismiss.mock.calls.length).toBe(1);
    act(() =>
      screen.requests.onChangeUserInputCustomAnswer(middle.requestId, question.id, "Other draft"),
    );
    let secondResponse: Promise<unknown>;
    act(() => {
      secondResponse =
        kind === "submit"
          ? screen.requests.onSubmitUserInput(middle.requestId)
          : screen.requests.onDismissUserInput(middle.requestId);
    });

    await act(async () => {
      late.resolve(AsyncResult.success(undefined));
      await firstResponse;
    });
    expect(screen.requests.activePendingUserInput?.requestId).toBe(middle.requestId);
    expect(screen.requests.respondingUserInputId).toBe(middle.requestId);
    expect(screen.requests.activePendingUserInputDrafts[question.id]?.customAnswer).toBe(
      "Other draft",
    );
    expect(command.mock.calls.map(([call]) => call.input.requestId)).toEqual([
      first.requestId,
      middle.requestId,
    ]);
    await act(async () => {
      other.resolve(AsyncResult.success(undefined));
      await secondResponse;
    });
    expect(screen.requests.respondingUserInputId).toBeNull();
  },
);

it("surfaces a failed checkout quick tap, keeps its exact answer, and clears the error for a retry", async () => {
  const checkoutQuestion = {
    id: "checkout-recovery",
    header: "Checkout unavailable",
    question: "Choose how to continue",
    options: [{ value: "conversation", label: "Continue only", description: "Keep chatting" }],
    allowCustomAnswer: false,
    multiSelect: false,
  } as const;
  const checkout = {
    ...first,
    responseCapability: "message" as const,
    questions: [checkoutQuestion],
  };
  using screen = renderRequests(checkout);
  services.answer.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail(new Error("Checkout moved."))),
  );
  const tap = () =>
    screen.requests.onSelectUserInputOption(checkout.requestId, checkoutQuestion, "conversation");

  await act(async () => {
    tap();
  });
  expect(services.answer).toHaveBeenCalledExactlyOnceWith({
    environmentId: services.thread.environmentId,
    input: {
      threadId: services.thread.id,
      requestId: checkout.requestId,
      answers: { "checkout-recovery": "conversation" },
    },
  });
  expect(screen.requests.activeUserInputError).toBe("Checkout moved.");
  expect(screen.requests.respondingUserInputId).toBeNull();
  expect(screen.requests.activePendingUserInputAnswers).toEqual({
    "checkout-recovery": "conversation",
  });

  const reply = Promise.withResolvers<unknown>();
  services.answer.mockReturnValueOnce(reply.promise);
  act(() => {
    tap();
  });
  expect(screen.requests.activeUserInputError).toBeUndefined();
  expect(screen.requests.respondingUserInputId).toBe(checkout.requestId);
  await act(async () => reply.resolve(AsyncResult.success(undefined)));
  expect(screen.requests.activeUserInputError).toBeUndefined();
  expect(screen.requests.respondingUserInputId).toBeNull();
});

it("scopes dismissal failures and ignores an error arriving after authoritative resolution", async () => {
  using screen = renderRequests(first, middle);
  const thread = services.thread;
  const announce = makeThreadRequestsResolvedAnnouncer(
    EnvironmentId.make(thread.environmentId),
    ThreadId.make(thread.id),
  );
  const pending = [first, middle].map(({ requestId }) => ({
    id: requestId,
    status: "pending" as const,
  }));
  act(() => announce(pending));
  services.dismiss.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(null)));
  await act(async () => {
    await screen.requests.onDismissUserInput(first.requestId);
  });
  expect(screen.requests.activeUserInputError).toBe("Failed to dismiss the question.");
  act(() => screen.requests.userInputPager?.selectNext?.());
  expect(screen.requests.activeUserInputError).toBeUndefined();
  act(() => screen.requests.userInputPager?.selectPrevious?.());
  expect(screen.requests.activeUserInputError).toBe("Failed to dismiss the question.");
  act(() => announce([pending[1]!]));
  expect(screen.requests.activeUserInputError).toBeUndefined();

  const late = Promise.withResolvers<unknown>();
  services.dismiss.mockReturnValueOnce(late.promise);
  let response: Promise<unknown>;
  act(() => {
    response = screen.requests.onDismissUserInput(first.requestId);
    announce(pending);
    announce([pending[1]!]);
  });
  await act(async () => {
    late.reject(new Error("Late failure."));
    await response;
  });
  expect(screen.requests.activeUserInputError).toBeUndefined();
  expect(screen.requests.respondingUserInputId).toBeNull();
});

it("surfaces failures from composer approval feedback and decline and clears the responder after a throw", async () => {
  const approval = {
    requestId: RuntimeRequestId.make("composer-approval"),
    requestKind: "command" as const,
    createdAt: first.createdAt,
    responseCapability: "live" as const,
    supportsFeedback: true,
  };
  using screen = renderRequests();
  screen.update({ approvals: [approval], userInputs: [] });
  services.approve.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail(new Error("Feedback rejected."))),
  );
  await act(async () => {
    expect(
      await sendApprovalFeedback(approval, "Try again", screen.requests.onRespondToApproval),
    ).toBe(false);
  });
  expect(services.approve.mock.calls[0]?.[0].input).toMatchObject({
    decision: "decline",
    feedback: "Try again",
  });
  expect(screen.requests.activeApprovalError).toBe("Feedback rejected.");
  expect(screen.requests.respondingApprovalId).toBeNull();

  const result = Promise.withResolvers<unknown>();
  services.approve.mockReturnValueOnce(result.promise);
  let declined: Promise<boolean>;
  act(() => {
    declined = declinePendingApprovals([approval], screen.requests.onRespondToApproval);
  });
  expect(screen.requests.activeApprovalError).toBeUndefined();
  expect(screen.requests.respondingApprovalId).toBe(approval.requestId);
  await act(async () => {
    result.reject(new Error("Approval connection failed."));
    expect(await declined).toBe(false);
  });
  expect(screen.requests.activeApprovalError).toBe("Approval connection failed.");
  expect(screen.requests.respondingApprovalId).toBeNull();
  await act(async () => {
    await screen.requests.onRespondToApproval(approval.requestId, "accept");
  });
  expect(screen.requests.activeApprovalError).toBeUndefined();
});

it.each([
  { keyboardHeight: 0, capability: "live", actionLabel: "Queue", dispatchMode: "queue" },
  { keyboardHeight: 336, capability: "live", actionLabel: "Queue", dispatchMode: "queue" },
  { keyboardHeight: 336, capability: "message", actionLabel: "Steer", dispatchMode: "auto" },
] as const)(
  "sends ordinary chat with a $capability Input open and a $keyboardHeight-point keyboard",
  async ({ keyboardHeight, capability, actionLabel, dispatchMode }) => {
    using screen = renderRequests(first);
    const threadId = ThreadId.make(services.thread.id);
    const environmentId = EnvironmentId.make(services.thread.environmentId);
    const runId = RunId.make("busy");
    screen.update(
      {
        userInputs: [{ ...first, responseCapability: capability }],
        approvals: [
          {
            requestId: RuntimeRequestId.make("approval"),
            requestKind: "command",
            createdAt: first.createdAt,
            responseCapability: "live",
            supportsFeedback: true,
          },
        ],
      },
      services.thread,
    );
    services.chat = "An ordinary follow-up";
    services.projection = {
      ...v2Projection,
      thread: { ...v2Projection.thread, id: threadId },
      runs: [
        {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: v2Projection.thread.providerInstanceId,
          modelSelection: v2Projection.thread.modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("original"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "waiting",
          requestedAt: v2Now,
          startedAt: v2Now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      ],
      runtimeRequests: [
        {
          id: first.requestId,
          nodeId: NodeId.make("node"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability:
            capability === "live"
              ? { type: "live", providerSessionId: ProviderSessionId.make("session") }
              : { type: "message" },
          createdAt: v2Now,
          resolvedAt: null,
        },
      ],
    };
    const send = vi.fn();
    function Editors() {
      const requests = useSelectedThreadRequests();
      const composer = useThreadComposerState({ startSideChat: async () => false });
      const [height, setHeight] = useState(0);
      const redirect = approvalRedirectTarget(
        requests.activePendingApprovals,
        requests.activePendingUserInput !== null,
      );
      const label = resolveComposerSendPresentation({
        running: composer.activeThreadBusy,
        canSteer: composer.canSteerActiveTurn,
        editingQueuedMessage: false,
        followUpBehavior: "steer",
        deliveryDeferred: false,
      }).label;
      return (
        <>
          <div data-keyboard-height={height}>
            {requests.activePendingUserInput ? (
              <input
                aria-label="Input answer"
                onFocus={() => setHeight(keyboardHeight)}
                value={requests.activePendingUserInputDrafts[question.id]?.customAnswer ?? ""}
                onChange={(event) =>
                  requests.onChangeUserInputCustomAnswer(
                    first.requestId,
                    question.id,
                    event.target.value,
                  )
                }
              />
            ) : null}
            <output>{requests.activePendingUserInputDrafts[question.id]?.customAnswer}</output>
            <input aria-label="Chat" defaultValue={services.chat} />
            <button
              type="button"
              onClick={() =>
                send(
                  composer.onSendMessage(
                    "steer",
                    redirect
                      ? async () => {
                          await requests.onRespondToApproval(redirect.requestId, "decline");
                          return true;
                        }
                      : undefined,
                  ),
                )
              }
            >
              {label}
            </button>
          </div>
        </>
      );
    }
    // This is a React integration harness for the two stores and send path. The native keyboard
    // and viewport budget are covered separately from React's synthetic focus and send.
    document.body.append(screen.element);
    try {
      screen.render(<Editors />);
      const answer = screen.element.querySelector<HTMLInputElement>('[aria-label="Input answer"]')!;
      act(() => {
        answer.focus();
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        set.call(answer, "Input draft");
        answer.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(
        screen.element
          .querySelector("[data-keyboard-height]")
          ?.getAttribute("data-keyboard-height"),
      ).toBe(String(keyboardHeight));
      expect(screen.element.querySelector("output")?.textContent).toBe("Input draft");
      expect(screen.element.querySelector("button")?.textContent).toBe(actionLabel);
      await act(async () => {
        screen.element.querySelector("button")!.click();
        await send.mock.calls[0]?.[0];
      });
      expect(services.enqueue).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          environmentId,
          threadId,
          text: "An ordinary follow-up",
          dispatchMode,
        }),
      );
      expect(services.answer).not.toHaveBeenCalled();
      expect(services.dismiss).not.toHaveBeenCalled();
      expect(services.approve).not.toHaveBeenCalled();
      expect(screen.element.querySelector('[aria-label="Input answer"]')).toBe(answer);
      expect(answer.value).toBe("Input draft");
    } finally {
      screen.element.remove();
    }
  },
);
