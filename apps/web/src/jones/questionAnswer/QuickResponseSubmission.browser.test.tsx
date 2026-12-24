/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import {
  EnvironmentId,
  NodeId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { UserInputQuestion } from "@t3tools/contracts/providerRuntime";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useLayoutEffect } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { startAnswerDraftBridge } from "../attentionNotifications/answerDraftBridge";
import { getAnswerDraftStore } from "../attentionNotifications/attentionStores";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { ComposerPendingUserInputPanel } from "../../components/chat/ComposerPendingUserInputPanel";
import {
  usePendingUserInputDraft,
  usePendingThreadRequests,
} from "../../components/chat/usePendingThreadRequests";
import {
  changeQuestionAttachmentPreparation,
  questionAttachmentDraftId,
} from "../../questionAttachments";

const { respond } = vi.hoisted(() => ({ respond: vi.fn() }));
vi.mock(import("../../state/use-orchestration-command"), () => ({
  useOrchestrationCommand: () => respond,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../components/ChatMarkdown"), async (original) => ({
  ...(await original()),
  default: (({ text }: { text: string }) => <p>{text}</p>) as never,
}));

let requests: ReturnType<typeof usePendingThreadRequests> &
  ReturnType<typeof usePendingUserInputDraft>;
let fixture = 0;
function Questions({
  questions,
  capability = "message",
  appOwned = false,
}: {
  questions: UserInputQuestion[];
  capability?: "message" | "live";
  appOwned?: boolean;
}) {
  const projection = makeThreadProjectionFixture();
  const threadId = ThreadId.make(`quick-response-${fixture}`);
  const requestId = RuntimeRequestId.make(
    `${appOwned ? "user-response:" : ""}quick-response-${fixture}`,
  );
  const environmentId = EnvironmentId.make("quick-response-env");
  const nodeId = NodeId.make(requestId);
  const serverProjection: Parameters<typeof derivePendingThreadRequests>[0] &
    Pick<typeof projection, "thread"> = {
    ...projection,
    thread: { ...projection.thread, id: threadId },
    runtimeRequests: [
      {
        id: requestId,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability:
          capability === "live"
            ? { type: "live", providerSessionId: ProviderSessionId.make("synthetic-provider") }
            : { type: "message" },
        createdAt: projection.updatedAt,
        resolvedAt: null,
      },
    ],
    turnItems: [
      {
        id: TurnItemId.make(requestId),
        threadId,
        runId: null,
        nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed",
        title: null,
        startedAt: projection.updatedAt,
        completedAt: projection.updatedAt,
        updatedAt: projection.updatedAt,
        type: "user_input_request",
        requestId,
        questions,
      },
    ],
  };
  const state = usePendingThreadRequests({
    environmentId,
    activeThreadId: threadId,
    serverProjection,
    pendingRequests: derivePendingThreadRequests(serverProjection),
    supportsQuestionAttachments: true,
    composerDraftTarget: { environmentId, threadId },
    setComposerDraftPrompt: (target, prompt) =>
      useComposerDraftStore.getState().setPrompt(target, prompt),
    setThreadError: () => {},
  });
  const drafts = usePendingUserInputDraft({
    environmentId,
    activeThreadId: threadId,
    activePendingUserInput: state.activePendingUserInput,
    supportsQuestionAttachments: true,
  });
  useLayoutEffect(() => {
    requests = { ...state, ...drafts };
  });
  return (
    <ComposerPendingUserInputPanel
      pendingUserInputs={state.pendingUserInputs}
      cwd="/synthetic"
      threadRef={{ environmentId, threadId }}
      respondingRequestIds={state.respondingRequestIds}
      answers={drafts.activePendingDraftAnswers}
      questionIndex={drafts.activePendingQuestionIndex}
      onToggleOption={state.onSelectActivePendingUserInputOption}
      onChangeCustomAnswer={state.onChangeActivePendingUserInputCustomAnswer}
      onPrevious={state.onPreviousActivePendingUserInputQuestion}
      onSelectQuestion={state.onSelectActivePendingUserInputQuestion}
      onAdvance={state.onAdvanceActivePendingUserInput}
      onDismiss={state.onDismissUserInput}
    />
  );
}
const question = (id: string, multiSelect = false): UserInputQuestion => ({
  id,
  header: id,
  question: `Choose ${id}`,
  multiSelect,
  options: [
    { label: "Done", description: "Task completed", value: "completed" },
    { label: "Blocked", description: "Needs attention", value: "blocked" },
  ],
});
async function click(label: string) {
  const button = [...document.querySelectorAll("button")].find((entry) =>
    entry.textContent?.includes(label),
  );
  expect(button, label).toBeDefined();
  await act(() => button!.click());
}
function setup(): Disposable {
  fixture++;
  respond.mockReset();
  respond.mockResolvedValue(AsyncResult.success(undefined));
  return { [Symbol.dispose]: () => respond.mockReset() };
}

it.each(["message", "live"] as const)(
  "submits a %s single choice on click without Send",
  async (capability) => {
    using _fixture = setup();
    await using _screen = await render(
      <Questions questions={[question("action")]} capability={capability} />,
    );
    await click("Done");
    expect(respond).toHaveBeenCalledTimes(1);
    expect(respond).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ answers: { action: "completed" } }),
      }),
    );
  },
);

it("includes typed notes, fences duplicate clicks and retries the same choice after failure", async () => {
  using _fixture = setup();
  let finish!: (value: unknown) => void;
  respond.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await using _screen = await render(<Questions questions={[question("action")]} />);
  await act(() =>
    requests.onChangeActivePendingUserInputCustomAnswer("action", "Verified workspace B"),
  );
  await act(() => {
    requests.onSelectActivePendingUserInputOption("action", "completed");
    requests.onSelectActivePendingUserInputOption("action", "completed");
  });
  expect(respond).toHaveBeenCalledTimes(1);
  await act(() => finish(AsyncResult.failure(Cause.fail(new Error("Synthetic failure")))));
  await click("Done");
  expect(respond).toHaveBeenCalledTimes(2);
  expect(respond).toHaveBeenLastCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({
        answers: { action: "completed\nNote: Verified workspace B" },
      }),
    }),
  );
  await act(() => finish(AsyncResult.success(undefined)));
});

it("advances choices and sends the complete batch even when the last missing answer is earlier", async () => {
  using _fixture = setup();
  await using _screen = await render(
    <Questions questions={[question("first"), question("second"), question("third")]} />,
  );
  await act(() => requests.onSelectActivePendingUserInputQuestion(2));
  await click("Done");
  expect(requests.activePendingQuestionIndex).toBe(0);
  await click("Done");
  expect(requests.activePendingQuestionIndex).toBe(1);
  expect(respond).not.toHaveBeenCalled();
  await click("Blocked");
  expect(respond).toHaveBeenCalledTimes(1);
  expect(respond).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({
        answers: { first: "completed", second: "blocked", third: "completed" },
      }),
    }),
  );
});

it("keeps multi-select editable until explicit submission", async () => {
  using _fixture = setup();
  await using _screen = await render(<Questions questions={[question("many", true)]} />);
  await click("Done");
  await click("Blocked");
  expect(respond).not.toHaveBeenCalled();
  await click("Send");
  expect(respond).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({ answers: { many: ["completed", "blocked"] } }),
    }),
  );
});

it("blocks unfinished attachment preparation and never submits merely because it finishes", async () => {
  using _fixture = setup();
  await using _screen = await render(<Questions questions={[question("action")]} />);
  const key = questionAttachmentDraftId(
    EnvironmentId.make("quick-response-env"),
    ThreadId.make(`quick-response-${fixture}`),
    `quick-response-${fixture}`,
    "action",
  );
  await act(() => changeQuestionAttachmentPreparation(key, 1));
  await click("Done");
  expect(respond).not.toHaveBeenCalled();
  expect(requests.activePendingDraftAnswers.action?.selectedOptionValues).toEqual(["completed"]);
  await act(() => changeQuestionAttachmentPreparation(key, -1));
  expect(respond).not.toHaveBeenCalled();
  await click("Done");
  expect(respond).toHaveBeenCalledTimes(1);
});

it("uses digit shortcuts to advance and send, while ignoring held and composing keys", async () => {
  using _fixture = setup();
  await using _screen = await render(
    <Questions questions={[question("first"), question("second")]} />,
  );
  const digit = (extra = {}) =>
    act(() =>
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "1", bubbles: true, cancelable: true, ...extra }),
      ),
    );
  await digit();
  expect(requests.activePendingQuestionIndex).toBe(1);
  await digit({ repeat: true });
  await digit({ isComposing: true });
  expect(respond).not.toHaveBeenCalled();
  await digit();
  expect(respond).toHaveBeenCalledTimes(1);
});

it.each(["Approve", "Deny"])(
  "submits %s for an existing optionless approval request",
  async (choice) => {
    using _fixture = setup();
    await using _screen = await render(
      <Questions
        appOwned
        questions={[
          {
            id: "response",
            header: "Action needed",
            question: "Approve one additional diagnostic run in a 45-minute window?",
            options: [],
            multiSelect: false,
            allowCustomAnswer: true,
          },
        ]}
      />,
    );
    expect(document.body.textContent).toContain(
      "Authorize only the action and limits described above.",
    );
    expect(document.body.textContent).toContain(
      "Do not authorize the requested action; keep it on hold.",
    );
    expect(respond).not.toHaveBeenCalled();
    await click(choice);
    expect(respond).toHaveBeenCalledTimes(1);
    expect(respond).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ answers: { response: choice } }),
      }),
    );
  },
);

it("keeps the ordinary draft separate from written answer edits, choices and undo", async () => {
  using _fixture = setup();
  const target = {
    environmentId: EnvironmentId.make("quick-response-env"),
    threadId: ThreadId.make(`quick-response-${fixture}`),
  };
  useComposerDraftStore.getState().setPrompt(target, "ordinary reply");
  await using _screen = await render(
    <Questions questions={[question("action")]} capability="live" />,
  );
  await act(() => requests.onChangeActivePendingUserInputCustomAnswer("action", "answer only"));
  expect(useComposerDraftStore.getState().getComposerDraft(target)?.prompt).toBe("ordinary reply");
  // Keep the request open so undo can restore its set-aside text.
  respond.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("retry"))));
  await click("Done");
  expect(useComposerDraftStore.getState().getComposerDraft(target)?.prompt).toBe(
    "ordinary reply\n\nanswer only",
  );
  await act(() => requests.onChangeActivePendingUserInputCustomAnswer("action", "answer only"));
  expect(useComposerDraftStore.getState().getComposerDraft(target)?.prompt).toBe("ordinary reply");
});

/** Puts text on the real clipboard, then pastes it into the open question's answer box. */
async function pasteAnswer(text: string) {
  const source = document.createElement("textarea");
  document.body.append(source);
  source.value = text;
  source.select();
  await userEvent.copy();
  source.remove();
  await userEvent.click(answerBox());
  await userEvent.paste();
}
const answerBox = () =>
  document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Your answer"]')!;

it("keeps long pasted answers and the open question when the notification list drops the draft", async () => {
  using _fixture = setup();
  const shared = getAnswerDraftStore();
  const stopBridge = startAnswerDraftBridge(shared);
  // The dock retires shared drafts its list does not name. That list has one request per thread,
  // so a question that is open and pending can be missing from it.
  const retireUnlisted = () => act(() => shared.prune(new Set()));
  const paragraph = `I'd keep "high" for now, and here's why:\n\n1. It's what we've measured.\n`;
  const first = paragraph.repeat(40).trim();
  const second = paragraph.repeat(10).trim();
  expect(first.length).toBeGreaterThan(2_500);
  try {
    await using _screen = await render(
      <Questions questions={[question("effort"), question("antigravity")]} />,
    );
    await pasteAnswer(first);
    await expect.poll(() => answerBox().value).toBe(first);
    await retireUnlisted();

    await click("Continue");
    expect(requests.activePendingQuestionIndex).toBe(1);
    expect(requests.activePendingDraftAnswers.effort?.customAnswer).toBe(first);
    await retireUnlisted();

    await pasteAnswer(second);
    expect(requests.activePendingQuestionIndex).toBe(1);
    await expect.poll(() => answerBox().value).toBe(second);
    await retireUnlisted();

    await click("Back");
    expect(answerBox().value).toBe(first);
    await retireUnlisted();
    await click("Continue");
    expect(answerBox().value).toBe(second);
    await click("Send");
    expect(respond).toHaveBeenCalledTimes(1);
    expect(respond).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ answers: { effort: first, antigravity: second } }),
      }),
    );
  } finally {
    stopBridge();
    shared.prune(new Set());
  }
});
