/* oxlint-disable t3code/no-mock-soup-in-tests -- the recorder, the send command and thread sync are all outside this window */
import "~/index.css";
import "@fontsource-variable/inter";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { answerDraftKey } from "@t3tools/client-runtime/jones/attention-notifications";
import {
  NodeId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2UserInputQuestion,
  type SuperwhisperArmState,
  type SuperwhisperArmStatus,
  type SuperwhisperDeliveryPayload,
  type SuperwhisperQuestionTarget,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { act, render, stubGlobal } from "../../../test/render";
import { ComposerBanner } from "../../components/chat/ComposerBanner";
import { ComposerSurface } from "../../components/chat/ComposerSurface";
import { ComposerPendingUserInputPanel } from "../../components/chat/ComposerPendingUserInputPanel";
import {
  usePendingThreadRequests,
  usePendingUserInputDraft,
} from "../../components/chat/usePendingThreadRequests";
import { ToastProvider } from "../../components/ui/toast";
import { useComposerDraftStore } from "../../composerDraftStore";
import {
  changeQuestionAttachmentPreparation,
  questionAttachmentDraftId,
  usePendingUserInputAnswers,
  usePendingUserInputQuestionIndex,
} from "../../questionAttachments";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentThreadDetails } from "../../state/threads";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { getAnswerDraftStore } from "../attentionNotifications/attentionStores";
import { SuperwhisperCoordinator } from "./SuperwhisperCoordinator";
import { startQuestionCaptureFollower } from "./questionCaptureRelay";
import { rehydrateQuestionMarksForTests, useQuestionMarks } from "./questionMarks";
import { useSuperwhisperStore } from "./superwhisperStore";
import { armFixture, bridgeFixture, localId } from "./superwhisperTestFixtures";

const { respond } = vi.hoisted(() => ({ respond: vi.fn() }));
vi.mock(import("../../state/use-orchestration-command"), async (original) => ({
  ...(await original()),
  useOrchestrationCommand: () => respond,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const thread = Atom.keepAlive(Atom.make(null));
  const status = Atom.keepAlive(Atom.make("live"));
  return {
    ...actual,
    environmentThreadDetails: {
      ...actual.environmentThreadDetails,
      quietThreadAtom: () => thread,
      statusAtom: () => status,
    },
  } as never;
});
vi.mock(import("../../components/ChatMarkdown"), async (original) => ({
  ...(await original()),
  default: (({ text }: { text: string }) => <p>{text}</p>) as never,
}));

const START = 1_800_000_000_000;
type Question = OrchestrationV2UserInputQuestion;

const text = (id: string, extra: Partial<Question> = {}): Question => ({
  id,
  header: id,
  question: `What about ${id}?`,
  options: [],
  multiSelect: false,
  ...extra,
});
const choice = (id: string, extra: Partial<Question> = {}): Question =>
  text(id, {
    options: [
      { label: "Blue", description: "The calm one" },
      { label: "Green", description: "The loud one" },
    ],
    ...extra,
  });

let fixtureCount = 0;

function setup(
  questions: Question[],
  {
    questionTargets,
    capability = "live",
  }: { questionTargets?: boolean; capability?: "live" | "message" } = { questionTargets: true },
) {
  fixtureCount++;
  const threadId = ThreadId.make(`asks-${fixtureCount}`);
  const requestId = RuntimeRequestId.make(`request-${fixtureCount}`);
  const ref = scopeThreadRef(localId, threadId);
  const threadAtom = environmentThreadDetails.quietThreadAtom(ref) as never;
  const setRequestStatus = (status: "pending" | "resolved" | "cancelled") => {
    const projection = makeThreadProjectionFixture();
    const nodeId = NodeId.make(requestId);
    appAtomRegistry.set(threadAtom, {
      environmentId: localId,
      projection: {
        ...projection,
        thread: { ...projection.thread, id: threadId },
        runtimeRequests: [
          {
            id: requestId,
            nodeId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status,
            responseCapability:
              capability === "live"
                ? { type: "live", providerSessionId: ProviderSessionId.make("synthetic") }
                : { type: "message" },
            createdAt: projection.updatedAt,
            resolvedAt: null,
          },
        ],
        turnItems: [
          {
            id: TurnItemId.make(requestId),
            threadId,
            nodeId,
            ordinal: 0,
            type: "user_input_request",
            requestId,
            questions,
          },
        ],
      },
    } as never);
  };
  setRequestStatus("pending");
  respond.mockReset();
  respond.mockResolvedValue(AsyncResult.success(undefined));
  useSuperwhisperStore.getState().resetForTests();
  usePendingUserInputAnswers.setState({}, true);
  usePendingUserInputQuestionIndex.setState({}, true);
  useComposerDraftStore.setState({ draftsByThreadKey: {} });
  const recorder = bridgeFixture(questionTargets === undefined ? {} : { questionTargets });
  const global = stubGlobal("desktopBridge", { superwhisper: recorder.bridge });
  const target: SuperwhisperQuestionTarget = {
    kind: "question",
    environmentId: localId,
    threadId,
    requestId,
    questionId: questions[0]!.id,
  };
  const armId = `arm-${fixtureCount}`;
  // Like the desktop, a status read reports the capture that is under way.
  let active: SuperwhisperArmStatus | null = null;
  const { getStatus } = recorder.bridge;
  const readStatus = getStatus.getMockImplementation()!;
  getStatus.mockImplementation(async () => ({
    ...(await readStatus()),
    activeArms: active ? [active] : [],
  }));
  recorder.bridge.cancel.mockImplementation(async () => {
    active = null;
    return { cancelled: true, arm: null };
  });
  recorder.bridge.acknowledgeDelivery.mockImplementation(async () => {
    active = null;
    return { acknowledged: true };
  });
  recorder.bridge.arm.mockImplementation(async (input) => {
    active = { ...armFixture(input.target, armId), armedAt: new Date(START).toISOString() };
    return active;
  });
  const armState = (state: SuperwhisperArmState) => {
    active = { ...armFixture(target, armId), state };
    const arm = active;
    return act(() => recorder.emit({ type: "arm-updated", arm }));
  };
  const answersKey = JSON.stringify([localId, threadId, requestId]);
  return {
    ...recorder,
    ref,
    requestId,
    target,
    armId,
    armState,
    setRequestStatus,
    answer: (questionId: string) =>
      usePendingUserInputAnswers.getState()[answersKey]?.[questionId]?.customAnswer,
    index: () => usePendingUserInputQuestionIndex.getState()[answersKey] ?? 0,
    draftPrompt: () => useComposerDraftStore.getState().getComposerDraft(ref)?.prompt ?? "",
    /** Delivers sentences, each spoken from the given second at five words a second. */
    deliver: async (
      sentences: ReadonlyArray<readonly [string, number]>,
      overrides: Partial<SuperwhisperDeliveryPayload> = {},
    ) => {
      const segments = sentences.flatMap(([sentence, from]) =>
        sentence.split(" ").map((word, index) => ({
          text: word,
          startMs: from * 1_000 + index * 200,
          endMs: from * 1_000 + index * 200 + 180,
        })),
      );
      const spoken = sentences.map(([sentence]) => sentence).join(" ");
      const delivery: SuperwhisperDeliveryPayload = {
        armId,
        deliveryId: `delivery-${fixtureCount}`,
        target,
        folderId: `folder-${fixtureCount}`,
        text: spoken,
        rawText: spoken,
        usedLlmResult: false,
        modeName: null,
        languageModelName: null,
        durationMs: 60_000,
        timeline: { recordingStartedAtMs: START, segments },
        recordingEndedAtMs: START + 60_000,
        ...overrides,
      };
      await armState("delivering");
      await act(() => recorder.emit({ type: "delivery-ready", delivery }));
      await vi.waitFor(() => expect(recorder.bridge.acknowledgeDelivery).toHaveBeenCalled());
      return delivery;
    },
    [Symbol.dispose]() {
      global[Symbol.dispose]();
      useSuperwhisperStore.getState().resetForTests();
      appAtomRegistry.set(threadAtom, null as never);
    },
  };
}
type Fixture = ReturnType<typeof setup>;

function Card({ threadRef }: { threadRef: Fixture["ref"] }) {
  const { environmentId, threadId } = threadRef;
  const thread = useAtomValue(environmentThreadDetails.quietThreadAtom(threadRef));
  const requests = usePendingThreadRequests({
    environmentId,
    activeThreadId: threadId,
    serverProjection: thread?.projection ?? null,
    supportsQuestionAttachments: true,
    composerDraftTarget: threadRef,
    setComposerDraftPrompt: (target, prompt) =>
      useComposerDraftStore.getState().setPrompt(target, prompt),
    setThreadError: () => {},
  });
  const drafts = usePendingUserInputDraft({
    environmentId,
    activeThreadId: threadId,
    activePendingUserInput: requests.activePendingUserInput,
    supportsQuestionAttachments: true,
  });
  return (
    <ComposerSurface.Shell>
      <ComposerBanner.Attachment>
        <ComposerBanner.Root>
          <ComposerPendingUserInputPanel
            pendingUserInputs={requests.pendingUserInputs}
            cwd="/synthetic"
            threadRef={threadRef}
            respondingRequestIds={requests.respondingRequestIds}
            answers={drafts.activePendingDraftAnswers}
            questionIndex={drafts.activePendingQuestionIndex}
            onToggleOption={requests.onSelectActivePendingUserInputOption}
            onChangeCustomAnswer={requests.onChangeActivePendingUserInputCustomAnswer}
            onPrevious={requests.onPreviousActivePendingUserInputQuestion}
            onSelectQuestion={requests.onSelectActivePendingUserInputQuestion}
            onAdvance={requests.onAdvanceActivePendingUserInput}
            onDismiss={requests.onDismissUserInput}
            attachmentCapabilities={{
              supportsQuestionAttachments: true,
              attachmentUploadsCapabilityKnown: true,
              supportsAttachmentUploads: true,
              maxFileAttachmentBytes: null,
            }}
          />
        </ComposerBanner.Root>
      </ComposerBanner.Attachment>
    </ComposerSurface.Shell>
  );
}

const app = (fixture: Fixture, card = true, coordinatorKey = 0) => (
  <RegistryContext.Provider value={appAtomRegistry}>
    <ToastProvider timeout={0}>
      <SuperwhisperCoordinator key={coordinatorKey} />
      {card ? <Card threadRef={fixture.ref} /> : null}
    </ToastProvider>
  </RegistryContext.Provider>
);

const recorderButton = () => document.querySelector<HTMLButtonElement>("[data-question-capture]");
const captureStatus = () =>
  document.querySelector('[data-slot="question-capture-status"]')?.textContent ?? "";
const sendButton = () =>
  [...document.querySelectorAll("button")].find((entry) =>
    /^(Send|Continue|Sending…)$/.test(entry.textContent ?? ""),
  )!;
const answerBox = () =>
  document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Your answer"]')!;

const goTo = (number: number) =>
  act(() =>
    document
      .querySelector<HTMLButtonElement>(`button[aria-label^="Question ${number} of"]`)!
      .click(),
  );
async function pressAt(seconds: number) {
  await vi.waitFor(() => expect(recorderButton()).not.toBeNull());
  using _now = vi.spyOn(Date, "now").mockReturnValue(START + seconds * 1_000);
  await act(() => recorderButton()!.click());
}
async function pick(label: string) {
  const option = [...document.querySelectorAll("button")].find((entry) =>
    entry.textContent?.startsWith(label),
  )!;
  await act(() => option.click());
}

it("records one question, fills it, and moves to the next without sending", async () => {
  using fixture = setup([text("color"), text("size")]);
  await using _screen = await render(app(fixture));
  await pressAt(0);
  expect(fixture.bridge.arm).toHaveBeenCalledExactlyOnceWith({
    target: expect.objectContaining({ kind: "question", questionId: "color" }),
    modeProfile: "auto",
  });
  await fixture.armState("bound");
  expect(recorderButton()!.dataset.questionCapture).toBe("current");
  expect(captureStatus()).toContain("Still to answer: 2.");
  await fixture.deliver([["Use the blue one.", 0]]);
  expect(fixture.answer("color")).toBe("Use the blue one.");
  expect(respond).not.toHaveBeenCalled();
  expect(fixture.index()).toBe(1);
  await expect.element(page.getByText("Added to question 1. 1 question left.")).toBeVisible();
  expect(captureStatus()).toBe("");
});

it("answers two questions from one recording and sends exactly once", async () => {
  using fixture = setup([text("color"), text("size")]);
  await using _screen = await render(app(fixture));
  expect(sendButton().disabled).toBe(true);
  await pressAt(0);
  await fixture.armState("bound");
  // The recording is the answer, so Continue works before its text exists.
  await act(() => sendButton().click());
  expect(fixture.index()).toBe(1);
  expect(recorderButton()!.dataset.questionCapture).toBe("available");
  expect(recorderButton()!.ariaLabel).toBe("Answer this one from here");
  await pressAt(5);
  expect(fixture.bridge.arm).toHaveBeenCalledTimes(1);
  expect(captureStatus()).toContain("Answers questions 1 and 2.");
  expect(captureStatus()).toContain("Sends when the recording arrives.");
  expect(document.querySelectorAll("[data-question-covered]")).toHaveLength(2);
  await expect
    .element(page.getByRole("button", { name: "Question 1 of 2, in the current recording" }))
    .toBeVisible();
  const delivery = await fixture.deliver([
    ["Use the blue one.", 1],
    ["Keep it small.", 5.4],
  ]);
  await act(() => fixture.emit({ type: "delivery-ready", delivery }));
  expect(respond).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      input: expect.objectContaining({
        answers: { color: "Use the blue one.", size: "Keep it small." },
      }),
    }),
  );
  await expect.element(page.getByText("Sent Superwhisper recording")).toBeVisible();
});

it("holds a request that still has unanswered questions, leaving the filled ones editable", async () => {
  using fixture = setup(["one", "two", "three", "four", "five"].map((id) => text(id)));
  await using _screen = await render(app(fixture));
  await pressAt(0);
  await fixture.armState("bound");
  await goTo(2);
  await pressAt(5);
  await fixture.deliver([
    ["First answer.", 1],
    ["Second answer.", 5.4],
  ]);
  expect(respond).not.toHaveBeenCalled();
  await expect
    .element(page.getByText("Added to questions 1 and 2. 3 questions left."))
    .toBeVisible();
  expect(fixture.index()).toBe(2);
  await goTo(2);
  expect(answerBox().value).toBe("Second answer.");
  expect(answerBox().disabled).toBe(false);
});

it("holds for an optional question nobody touched", async () => {
  using fixture = setup([text("color"), text("notes", { required: false })]);
  await using _screen = await render(app(fixture));
  await pressAt(0);
  await fixture.deliver([["Blue.", 1]]);
  expect(respond).not.toHaveBeenCalled();
  expect(fixture.index()).toBe(1);
  // A manual Send still accepts it, as before.
  await act(() => sendButton().click());
  expect(respond).toHaveBeenCalledTimes(1);
});

it("holds while an attachment is still being prepared", async () => {
  using fixture = setup([text("color")]);
  await using _screen = await render(app(fixture));
  await pressAt(0);
  const attachments = questionAttachmentDraftId(
    localId,
    fixture.ref.threadId,
    fixture.requestId,
    "color",
  );
  await act(() => changeQuestionAttachmentPreparation(attachments, 1));
  await fixture.deliver([["Blue.", 1]]);
  expect(respond).not.toHaveBeenCalled();
  expect(fixture.answer("color")).toBe("Blue.");
  await act(() => changeQuestionAttachmentPreparation(attachments, -1));
});

it("stores a choice made during the recording and lets its arrival send", async () => {
  using fixture = setup([text("color"), choice("shade")]);
  await using _screen = await render(app(fixture));
  await pressAt(0);
  await fixture.armState("bound");
  await goTo(1);
  await act(() =>
    usePendingUserInputAnswers.setState({
      [JSON.stringify([localId, fixture.ref.threadId, fixture.requestId])]: {
        color: { customAnswer: "Typed first." },
      },
    }),
  );
  await goTo(2);
  await pick("Green");
  expect(respond).not.toHaveBeenCalled();
  expect(sendButton().ariaDisabled).toBe("true");
  await act(() => sendButton().click());
  answerBox().focus();
  await act(() =>
    answerBox().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
  );
  expect(respond).not.toHaveBeenCalled();
  expect(sendButton().getAttribute("aria-describedby")).toBe(
    document.querySelector('[data-slot="question-capture-status"]')!.id,
  );
  await fixture.deliver([["Then spoken.", 1]]);
  expect(respond).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      input: expect.objectContaining({
        answers: { color: "Typed first.\n\nThen spoken.", shade: "Green" },
      }),
    }),
  );
});

it.each([
  ["message", { selectedOptionValues: ["Green"], customAnswer: "Only on Friday." }],
  ["live", { customAnswer: "Only on Friday." }],
] as const)("treats a choice in a %s request as typing does", async (capability, expected) => {
  using fixture = setup([choice("shade"), text("size")], { questionTargets: true, capability });
  await using _screen = await render(app(fixture));
  await pick("Green");
  await goTo(1);
  await pressAt(0);
  await fixture.deliver([["Only on Friday.", 1]]);
  const key = JSON.stringify([localId, fixture.ref.threadId, fixture.requestId]);
  expect(usePendingUserInputAnswers.getState()[key]?.shade).toMatchObject(expected);
  expect(usePendingUserInputAnswers.getState()[key]?.shade?.selectedOptionValues ?? []).toEqual(
    "selectedOptionValues" in expected ? expected.selectedOptionValues : [],
  );
});

it("takes back the latest question, then cancels", async () => {
  using fixture = setup([text("color"), text("size")]);
  await using _screen = await render(app(fixture));
  await pressAt(0);
  await fixture.armState("bound");
  await goTo(2);
  await pressAt(5);
  await pressAt(6);
  expect(recorderButton()!.dataset.questionCapture).toBe("available");
  expect(fixture.bridge.cancel).not.toHaveBeenCalled();
  await goTo(1);
  expect(recorderButton()!.dataset.questionCapture).toBe("current");
  await pressAt(7);
  expect(fixture.bridge.cancel).toHaveBeenCalledExactlyOnceWith({ armId: fixture.armId });
  expect(recorderButton()!.dataset.questionCapture).toBe("idle");
  expect(useQuestionMarks.getState().entries).toEqual({});
  expect(captureStatus()).toBe("");
});

it("offers no new question once the recording has ended", async () => {
  using fixture = setup([text("color"), text("size")]);
  await using _screen = await render(app(fixture));
  await pressAt(0);
  await fixture.armState("stabilizing");
  await goTo(2);
  expect(recorderButton()!.disabled).toBe(true);
  await goTo(1);
  expect(recorderButton()!.disabled).toBe(false);
  await fixture.armState("delivering");
  expect(recorderButton()!.disabled).toBe(true);
});

it.each(["resolved", "cancelled"] as const)(
  "keeps the recording in the draft when the request is %s meanwhile",
  async (status) => {
    using fixture = setup([text("color")]);
    useComposerDraftStore.getState().setPrompt(fixture.ref, "Already typing.");
    await using _screen = await render(app(fixture));
    await pressAt(0);
    await act(() => fixture.setRequestStatus(status));
    const delivery = await fixture.deliver([["Use blue.", 1]]);
    expect(respond).not.toHaveBeenCalled();
    expect(fixture.draftPrompt()).toBe("Already typing.\n\nUse blue.");
    await expect.element(page.getByText("Superwhisper recording kept in draft")).toBeVisible();
    await act(() => fixture.emit({ type: "delivery-ready", delivery }));
    expect(fixture.draftPrompt()).toBe("Already typing.\n\nUse blue.");
  },
);

it("sends from another page, with the card closed", async () => {
  using fixture = setup([text("color"), text("size")]);
  await using screen = await render(app(fixture));
  await pressAt(0);
  await fixture.armState("bound");
  await goTo(2);
  await pressAt(5);
  await screen.rerender(app(fixture, false));
  await fixture.deliver([
    ["Blue.", 1],
    ["Small.", 5.4],
  ]);
  expect(respond).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      input: expect.objectContaining({ answers: { color: "Blue.", size: "Small." } }),
    }),
  );
});

it("keeps the marks through a reload, and fills a repeated delivery once", async () => {
  using fixture = setup([text("color"), text("size"), text("date")]);
  await using screen = await render(app(fixture));
  await pressAt(0);
  await fixture.armState("bound");
  await goTo(2);
  await pressAt(5);
  await act(() => rehydrateQuestionMarksForTests());
  await screen.rerender(app(fixture, true, 1));
  await vi.waitFor(() => expect(captureStatus()).toContain("Answers questions 1 and 2."));
  const delivery = await fixture.deliver([
    ["Blue.", 1],
    ["Small.", 5.4],
  ]);
  expect(fixture.answer("color")).toBe("Blue.");
  expect(fixture.answer("size")).toBe("Small.");
  await act(() => fixture.emit({ type: "delivery-ready", delivery }));
  expect(fixture.answer("size")).toBe("Small.");
});

it("keeps the answers and shows the error when sending fails", async () => {
  using fixture = setup([text("color")]);
  await using _screen = await render(app(fixture));
  respond.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("Synthetic failure"))));
  await pressAt(0);
  await fixture.deliver([["Blue.", 1]]);
  await expect
    .element(page.getByText("Couldn't send your answers. They're still filled in."))
    .toBeVisible();
  await expect.element(page.getByText("Synthetic failure")).toBeVisible();
  expect(answerBox().value).toBe("Blue.");
  expect(sendButton().ariaDisabled).toBe("false");
});

it("gives every covered question the recording when it cannot be split", async () => {
  using fixture = setup([text("color"), text("size"), text("date")]);
  await using _screen = await render(app(fixture));
  await pressAt(0);
  await fixture.armState("bound");
  await goTo(2);
  await pressAt(5);
  await fixture.deliver([["Blue and small.", 1]], { timeline: null });
  expect(fixture.answer("color")).toBe("Blue and small.");
  expect(fixture.answer("size")).toBe("Blue and small.");
  await expect
    .element(page.getByText("The recording couldn't be split, so each question has all of it."))
    .toBeVisible();
});

it("warns about an empty recording and frees the card", async () => {
  using fixture = setup([text("color")]);
  await using _screen = await render(app(fixture));
  await pressAt(0);
  await fixture.deliver([["Blue.", 1]], { text: "  " });
  expect(fixture.answer("color")).toBeUndefined();
  expect(respond).not.toHaveBeenCalled();
  await expect.element(page.getByText("Superwhisper returned an empty transcript")).toBeVisible();
  expect(captureStatus()).toBe("");
});

it.each([{ questionTargets: false }, {}])(
  "hides the button from a desktop that cannot record for a question: %o",
  async (capabilities) => {
    using fixture = setup([text("color")], capabilities);
    await using _screen = await render(app(fixture));
    await vi.waitFor(() => expect(useSuperwhisperStore.getState().supported).toBe(true));
    expect(recorderButton()).toBeNull();
    await expect
      .element(page.getByRole("button", { name: "Attach files to answer" }))
      .toBeVisible();
  },
);

it("shows no button on a question without a written answer", async () => {
  using fixture = setup([text("color"), choice("shade", { allowCustomAnswer: false })]);
  await using _screen = await render(app(fixture));
  await pressAt(0);
  await goTo(2);
  expect(recorderButton()).toBeNull();
  expect(captureStatus()).toContain("Still to answer: 2.");
});

it("relays the pop-out window's presses, and lets it send what it completed", async () => {
  using fixture = setup([text("color")]);
  await using _screen = await render(app(fixture));
  const finish = vi.fn(async () => {});
  const stop = startQuestionCaptureFollower(finish);
  const key = answerDraftKey(localId, fixture.ref.threadId, fixture.requestId);
  try {
    getAnswerDraftStore().claimLease(key, "popout", { force: true });
    await pressAt(0);
    await vi.waitFor(() => expect(fixture.bridge.arm).toHaveBeenCalledTimes(1));
    expect(Object.values(useQuestionMarks.getState().entries)[0]?.marks).toEqual([
      { questionId: "color", pressedAt: START },
    ]);
    await fixture.deliver([["Blue.", 1]]);
    await vi.waitFor(() => expect(finish).toHaveBeenCalledTimes(1));
    expect(finish).toHaveBeenCalledWith(
      expect.objectContaining({ answers: { color: "Blue." }, shared: false }),
      true,
    );
    // The pop-out holds the attachments, so this window leaves the sending to it.
    expect(respond).not.toHaveBeenCalled();
  } finally {
    stop();
    getAnswerDraftStore().remove(key);
  }
});

it("keeps typed text clear of both icons on a narrow card", async () => {
  using fixture = setup([text("color"), text("size")]);
  const container = document.createElement("div");
  container.style.width = "320px";
  await using _screen = await render(app(fixture), { container });
  await pressAt(0);
  await fixture.armState("bound");
  const field = answerBox();
  const icons = recorderButton()!.closest<HTMLElement>("div.absolute")!;
  const textEnd =
    field.getBoundingClientRect().right - Number.parseFloat(getComputedStyle(field).paddingRight);
  expect(textEnd).toBeLessThanOrEqual(icons.getBoundingClientRect().left);
  expect(container.scrollWidth).toBeLessThanOrEqual(320);
});

it.each([
  ["de", "Beantwortet die Fragen 1 und 2.", "Wird gesendet, sobald die Aufnahme da ist."],
  ["pl", "Odpowiada na pytania 1 i 2.", "Zostanie wysłane, gdy dotrze nagranie."],
  ["ja", "質問 1、2 に回答します。", "録音が届くと送信されます。"],
])("names the covered questions in %s", async (locale, covers, sends) => {
  using fixture = setup([text("color"), text("size")]);
  await using _screen = await render(app(fixture), { locale });
  await pressAt(0);
  await fixture.armState("bound");
  await act(() =>
    document.querySelectorAll<HTMLButtonElement>("[aria-current] + button")[0]!.click(),
  );
  await pressAt(5);
  expect(captureStatus()).toContain(covers);
  expect(captureStatus()).toContain(sends);
});
