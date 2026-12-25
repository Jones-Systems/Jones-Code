/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { createMemoryHistory } from "@tanstack/react-router";
import {
  NodeId,
  ProviderSessionId,
  RuntimeRequestId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { DesktopSuperwhisperBridge } from "@t3tools/contracts/jones/superwhisper";
import type { UserInputQuestion } from "@t3tools/contracts/providerRuntime";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import "~/index.css";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  dispatchedCommands,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  refreshFakeShell,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import { act, render, stubGlobal } from "../../../test/render";
import { armFixture, bridgeFixture } from "../superwhisper/superwhisperTestFixtures";
import { useSuperwhisperStore } from "../superwhisper/superwhisperStore";

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

vi.mock(import("~/jones/hostStatus/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

// fakeEnvironment leaves shell.pendingRuntimeRequest null; keep the dock pruner from dropping the test's drafts.
vi.mock(import("~/jones/attentionNotifications/AttentionNotificationCoordinator"), () => ({
  AttentionNotificationCoordinator: () => <></>,
}));

vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  // Match custom Cmd+Left / Cmd+Right bindings for sidebar thread traversal on macOS.
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+arrowleft", command: "thread.previous" },
    { key: "mod+arrowright", command: "thread.next" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(keybindings) };
});

function makeQuestion(index: number, overrides?: Partial<UserInputQuestion>): UserInputQuestion {
  return {
    id: `q-${index}`,
    header: `Topic ${index}`,
    question: `Question prompt ${index}?`,
    options: [
      { label: `Option ${index}A`, description: `First choice for ${index}` },
      { label: `Option ${index}B`, description: `Second choice for ${index}` },
    ],
    multiSelect: false,
    ...overrides,
  };
}

function threadWithQuestions(name: string, questions: UserInputQuestion[]): FakeThread {
  const baseThread = threadWithHistory(name, 1);
  const requestId = RuntimeRequestId.make(`${name}-user-input`);
  const nodeId = NodeId.make(requestId);
  const timestamp = baseThread.runs[0]!.requestedAt;
  return {
    ...baseThread,
    runtimeRequests: [
      {
        id: requestId,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: {
          type: "live",
          providerSessionId: ProviderSessionId.make(`${name}-session`),
        },
        createdAt: timestamp,
        resolvedAt: null,
      },
    ],
    items: [
      ...baseThread.items,
      {
        id: TurnItemId.make(requestId),
        threadId: baseThread.id,
        runId: null,
        nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: baseThread.items.length,
        status: "completed",
        title: null,
        startedAt: timestamp,
        completedAt: timestamp,
        updatedAt: timestamp,
        type: "user_input_request",
        requestId,
        questions,
      },
    ],
  };
}

const path = (id: string) => `/${ENVIRONMENT_ID}/${id}`;
const fiveQuestions = () => [1, 2, 3, 4, 5].map((n) => makeQuestion(n));

// Batch consecutive shortcuts, releasing both keys each time. The card ignores key auto-repeat.
const pressPrevious = (count = 1) => userEvent.keyboard("{Meta>}{ArrowLeft}{/Meta}".repeat(count));
const pressNext = (count = 1) => userEvent.keyboard("{Meta>}{ArrowRight}{/Meta}".repeat(count));

async function openThreads(threadA: FakeThread, threadB: FakeThread) {
  await using stack = new AsyncDisposableStack();
  stack.use(installFakeEnvironment([threadA, threadB]));
  stack.use(vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel"));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(createMemoryHistory({ initialEntries: [path(threadA.id)] }));
  await router.load();
  stack.use(await render(<AppRoot router={router} />, { router: false }));
  await refreshFakeShell();
  const resources = stack.move();
  return { router, [Symbol.asyncDispose]: () => resources.disposeAsync() };
}

it("switches threads from the composer but clamps traversal at both ends of a focused question list", async () => {
  const threadA = threadWithQuestions("thread-a-bounds", fiveQuestions());
  const threadB = threadWithHistory("thread-b-other", 1);
  await using app = await openThreads(threadA, threadB);
  const { router } = app;

  await expect.element(page.getByText("Thread thread-b-other").first()).toBeVisible();
  await expect.element(page.getByText("Question prompt 1?")).toBeVisible();
  await expect.element(page.getByText("1/5")).toBeVisible();

  // Focused in the main composer (outside the question card): swaps threads as normal.
  const mainComposer = page.getByTestId("composer-editor");
  await userEvent.click(mainComposer);
  await pressNext();
  await vi.waitFor(() => expect(router.history.location.pathname).toBe(path(threadB.id)));

  // Swap back to thread A.
  await pressPrevious();
  await vi.waitFor(() => expect(router.history.location.pathname).toBe(path(threadA.id)));
  await expect.element(page.getByText("Question prompt 1?")).toBeVisible();

  // Click into the question card's response textarea: hotkeys step across questions.
  const answerField = page.getByLabelText("Your answer");
  await userEvent.click(answerField);

  // At 1/5, pressing previous clamps at 1/5 and does not switch threads.
  await pressPrevious();
  expect(router.history.location.pathname).toBe(path(threadA.id));
  await expect.element(page.getByText("1/5")).toBeVisible();

  // Step forward across questions while keeping focus in the textarea.
  await pressNext();
  await expect.element(page.getByText("2/5")).toBeVisible();
  await expect.element(page.getByText("Question prompt 2?")).toBeVisible();
  expect(document.activeElement).toBe(document.querySelector('textarea[aria-label="Your answer"]'));

  await pressNext();
  await expect.element(page.getByText("3/5")).toBeVisible();

  // Step back to 2/5, then forward to 5/5 and confirm clamping at the end (no submit / no thread switch).
  await pressPrevious();
  await expect.element(page.getByText("2/5")).toBeVisible();
  await pressNext(3);
  await expect.element(page.getByText("5/5")).toBeVisible();
  await pressNext();
  expect(router.history.location.pathname).toBe(path(threadA.id));
  await expect.element(page.getByText("5/5")).toBeVisible();

  await pressPrevious(4);
  await expect.element(page.getByText("1/5")).toBeVisible();
  expect(router.history.location.pathname).toBe(path(threadA.id));
  await expect.element(answerField).toHaveFocus();
});

it("keeps traversal in the card across answer controls until a timeline click or collapse restores thread switching", async () => {
  const threadA = threadWithQuestions("thread-a-q5", fiveQuestions());
  const threadB = threadWithHistory("thread-b-controls", 1);
  await using app = await openThreads(threadA, threadB);
  const { router } = app;

  await expect.element(page.getByText("1/5")).toBeVisible();
  await userEvent.click(page.getByLabelText("Your answer"));
  // Selecting an answer auto-advances to 2/5.
  await userEvent.click(page.getByRole("button", { name: /Option 1A/ }));
  await expect.element(page.getByText("2/5")).toBeVisible();
  await expect.element(page.getByText("Question prompt 2?")).toBeVisible();

  // Focus persisted on the card after the clicked option button unmounted.
  await pressPrevious();
  expect(router.history.location.pathname).toBe(path(threadA.id));
  await expect.element(page.getByText("1/5")).toBeVisible();
  expect(
    document.querySelector('[data-pending-user-input-card] button[aria-pressed="true"]')
      ?.textContent,
  ).toContain("Option 1A");

  // Clicking "Continue" on answered Q1 moves to unanswered Q2 (Continue becomes disabled),
  // and focus still persists on the card.
  await userEvent.click(page.getByRole("button", { name: "Continue" }));
  await expect.element(page.getByText("2/5")).toBeVisible();
  await pressNext();
  expect(router.history.location.pathname).toBe(path(threadA.id));
  await expect.element(page.getByText("3/5")).toBeVisible();

  // Digit shortcut still works while the card container holds focus.
  expect(document.activeElement?.hasAttribute("data-pending-user-input-card")).toBe(true);
  await userEvent.keyboard("1");
  await expect.element(page.getByText("2/5")).toBeVisible();

  // Clicking "Back" from 2/5 to 1/5 unmounts the Back button, yet focus stays in the card.
  await userEvent.click(page.getByRole("button", { name: "Back" }));
  await expect.element(page.getByText("1/5")).toBeVisible();
  await pressNext();
  expect(router.history.location.pathname).toBe(path(threadA.id));
  await expect.element(page.getByText("2/5")).toBeVisible();

  // Clicking non-focusable timeline text outside the card immediately restores thread switching.
  await userEvent.click(page.getByText("Answer 0 for thread-a-q5."));
  await pressNext();
  await vi.waitFor(() => expect(router.history.location.pathname).toBe(path(threadB.id)));

  // Return to thread A, engage the card, then collapse it: collapsed card restores thread switching.
  await pressPrevious();
  await vi.waitFor(() => expect(router.history.location.pathname).toBe(path(threadA.id)));
  await userEvent.click(page.getByLabelText("Your answer"));
  await userEvent.click(
    document.querySelector<HTMLButtonElement>("[data-pending-user-input-toggle]")!,
  );
  await pressNext();
  await vi.waitFor(() => expect(router.history.location.pathname).toBe(path(threadB.id)));
});

it("keeps thread traversal hotkeys switching threads when a prompt has only one question", async () => {
  const threadSingle = threadWithQuestions("thread-q1", [makeQuestion(1)]);
  const threadOther = threadWithHistory("thread-second", 1);
  await using app = await openThreads(threadSingle, threadOther);
  const { router } = app;

  await expect.element(page.getByText("Question prompt 1?")).toBeVisible();
  await userEvent.click(page.getByLabelText("Your answer"));
  await pressNext();
  await vi.waitFor(() => expect(router.history.location.pathname).toBe(path(threadOther.id)));
});

// Plain Enter with a Superwhisper recording running, through the real composer and its gate.

type Detect = NonNullable<DesktopSuperwhisperBridge["detectRecording"]>;
const answerField = () => page.getByLabelText("Your answer");
const composer = () => page.getByTestId("composer-editor");
const recording = () => vi.fn<Detect>(async () => ({ available: true }));
const answersSent = () =>
  dispatchedCommands().filter((command) => command.type === "runtime-request.respond");

async function openRecording(thread: FakeThread, detectRecording: Detect) {
  await using stack = new AsyncDisposableStack();
  const { bridge } = bridgeFixture({ questionTargets: true });
  let arms = 0;
  bridge.arm.mockImplementation(async ({ target }) =>
    armFixture(target, `${thread.id}-arm-${++arms}`),
  );
  useSuperwhisperStore.getState().resetForTests();
  stack.defer(() => useSuperwhisperStore.getState().resetForTests());
  const { router } = stack.use(
    await openThreads(thread, threadWithHistory(`${thread.id}-other`, 1)),
  );
  // Added once the app is up, since a desktop shell provides far more than the recorder.
  stack.use(
    stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getWindowZoomFactor: () => 1,
      superwhisper: { ...bridge, detectRecording },
    }),
  );
  await act(() => useSuperwhisperStore.setState({ supported: true, questionTargets: true }));
  await expect
    .element(page.getByRole("button", { name: "Answer with Superwhisper" }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Consume Superwhisper recording" }))
    .toBeVisible();
  const resources = stack.move();
  return { bridge, router, [Symbol.asyncDispose]: () => resources.disposeAsync() };
}

const threadTarget = (thread: FakeThread) => ({
  kind: "thread",
  environmentId: ENVIRONMENT_ID,
  threadId: thread.id,
});
const questionTarget = (thread: FakeThread, questionId: string) => ({
  ...threadTarget(thread),
  kind: "question",
  requestId: thread.runtimeRequests![0]!.id,
  questionId,
});
/** Lets React and an answered check finish, so a wrong capture would have been asked for. */
const settle = () => act(async () => {});

it.each([
  ["the empty composer", "thread", () => userEvent.click(composer())],
  ["the empty answer field", "question", () => userEvent.click(answerField())],
  ["the thread's messages", "question", () => userEvent.click(page.getByText(/^Answer 0 for/))],
  [
    "nothing",
    "question",
    async () => {
      await act(() => (document.activeElement as HTMLElement | null)?.blur());
      expect(document.activeElement).toBe(document.body);
    },
  ],
] as const)("Enter in %s records for the %s once and never cancels", async (place, kind, focus) => {
  const thread = threadWithQuestions(`enter-${place.replaceAll(/\W/g, "-")}`, [makeQuestion(1)]);
  const detect = recording();
  await using app = await openRecording(thread, detect);
  await focus();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(app.bridge.arm).toHaveBeenCalledOnce());
  expect(app.bridge.arm.mock.calls[0]![0].target).toEqual(
    kind === "thread" ? threadTarget(thread) : questionTarget(thread, "q-1"),
  );
  await settle();
  await userEvent.keyboard("{Enter}");
  await settle();
  expect(app.bridge.arm).toHaveBeenCalledOnce();
  expect(app.bridge.cancel).not.toHaveBeenCalled();
  expect(detect).toHaveBeenCalledOnce();
  expect(answersSent()).toEqual([]);
});

it("Enter keeps moving on during a question's recording, without marking the next question", async () => {
  const thread = threadWithQuestions("enter-advance", [makeQuestion(1), makeQuestion(2)]);
  const detect = recording();
  await using app = await openRecording(thread, detect);
  await userEvent.click(answerField());
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(app.bridge.arm).toHaveBeenCalledOnce());
  await expect.element(page.getByText("1/2")).toBeVisible();
  await settle();
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("2/2")).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await settle();
  await expect
    .element(page.getByRole("button", { name: "Answer this one from here" }))
    .toBeVisible();
  expect(app.bridge.arm).toHaveBeenCalledOnce();
  expect(app.bridge.cancel).not.toHaveBeenCalled();
  expect(detect).toHaveBeenCalledOnce();
});

it.each([
  ["nothing is recording", () => vi.fn<Detect>(async () => ({ available: false }))],
  ["the check fails", () => vi.fn<Detect>(async () => Promise.reject(new Error("Unreadable")))],
  ["the check stalls", () => vi.fn<Detect>(() => new Promise(() => {}))],
])("Enter in the answer field advances and sends exactly once when %s", async (name, make) => {
  const multiple = { multiSelect: true };
  const thread = threadWithQuestions(`enter-replay-${name.replaceAll(" ", "-")}`, [
    makeQuestion(1, multiple),
    makeQuestion(2, multiple),
    makeQuestion(3, multiple),
  ]);
  const detect = make();
  await using app = await openRecording(thread, detect);
  for (const number of [1, 2, 3]) {
    await expect.element(page.getByText(`${number}/3`)).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: new RegExp(`Option ${number}A`) }));
    await userEvent.click(answerField());
    await userEvent.keyboard("{Enter}");
    if (number === 3) break;
    await expect.element(page.getByText(`${number + 1}/3`), { timeout: 5_000 }).toBeVisible();
    await settle();
    await expect.element(page.getByText(`${number + 1}/3`)).toBeVisible();
  }
  await vi.waitFor(() => expect(answersSent()).toHaveLength(1), { timeout: 5_000 });
  await settle();
  expect(answersSent()).toHaveLength(1);
  expect(detect).toHaveBeenCalledTimes(3);
  expect(app.bridge.arm).not.toHaveBeenCalled();
});

it("Enter submits typed text and presses a focused option without a check", async () => {
  const thread = threadWithQuestions("enter-typed", [
    makeQuestion(1),
    makeQuestion(2, { multiSelect: true }),
  ]);
  const detect = recording();
  await using app = await openRecording(thread, detect);
  await userEvent.fill(answerField(), "Blue.");
  await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
  await expect.element(answerField()).toHaveValue("Blue.\n");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("2/2")).toBeVisible();
  const option = page.getByRole("button", { name: /Option 2A/ });
  await act(() => (option.element() as HTMLElement).focus());
  await userEvent.keyboard("{Enter}");
  await expect.element(option).toHaveAttribute("aria-pressed", "true");
  await settle();
  expect(detect).not.toHaveBeenCalled();
  expect(app.bridge.arm).not.toHaveBeenCalled();
});

it.each([true, false])(
  "Enter does nothing if the question or thread changes during the check (recording: %s)",
  async (available) => {
    const thread = threadWithQuestions(`enter-moved-${available}`, [
      makeQuestion(1),
      makeQuestion(2),
      makeQuestion(3),
    ]);
    const answers = [
      Promise.withResolvers<{ available: boolean }>(),
      Promise.withResolvers<{ available: boolean }>(),
    ] as const;
    const detect = vi.fn<Detect>();
    for (const { promise } of answers) detect.mockReturnValueOnce(promise);
    await using app = await openRecording(thread, detect);
    await userEvent.click(answerField());
    await userEvent.keyboard("{Enter}");
    await pressNext();
    await expect.element(page.getByText("2/3")).toBeVisible();
    await act(() => answers[0].resolve({ available }));
    await settle();
    await expect.element(page.getByText("2/3")).toBeVisible();

    await userEvent.click(page.getByText(/^Answer 0 for/));
    await userEvent.keyboard("{Enter}");
    expect(detect).toHaveBeenCalledTimes(2);
    await pressNext();
    await vi.waitFor(() =>
      expect(app.router.history.location.pathname).toBe(path(`${thread.id}-other`)),
    );
    await act(() => answers[1].resolve({ available }));
    await settle();
    expect(app.bridge.arm).not.toHaveBeenCalled();
    expect(answersSent()).toEqual([]);
  },
);

it("a second Enter in the composer during the question's check never arms both", async () => {
  const thread = threadWithQuestions("enter-both", [makeQuestion(1)]);
  const answer = Promise.withResolvers<{ available: boolean }>();
  const detect = vi.fn<Detect>(() => answer.promise);
  await using app = await openRecording(thread, detect);
  await userEvent.click(answerField());
  await userEvent.keyboard("{Enter}");
  await userEvent.click(composer());
  await userEvent.keyboard("{Enter}");
  await act(() => answer.resolve({ available: true }));
  await vi.waitFor(() => expect(app.bridge.arm).toHaveBeenCalled());
  await settle();
  expect(app.bridge.arm).toHaveBeenCalledOnce();
  expect(app.bridge.arm.mock.calls[0]![0].target).toEqual(questionTarget(thread, "q-1"));
  expect(detect).toHaveBeenCalledOnce();
});

it("a pending approval keeps Enter from recording for the question or the thread", async () => {
  const asking = threadWithQuestions("enter-approval", [makeQuestion(1)]);
  const request = asking.runtimeRequests![0]!;
  const item = asking.items.at(-1)!;
  const requestId = RuntimeRequestId.make("enter-approval-command");
  const nodeId = NodeId.make(requestId);
  const thread = {
    ...asking,
    runtimeRequests: [request, { ...request, id: requestId, nodeId, kind: "command" }],
    items: [
      ...asking.items,
      {
        ...item,
        id: TurnItemId.make(requestId),
        nodeId,
        ordinal: item.ordinal + 1,
        type: "approval_request",
        requestId,
        requestKind: "command",
        prompt: "Run the synthetic command",
      },
    ],
  } as FakeThread;
  const detect = recording();
  await using app = await openRecording(thread, detect);
  await expect.element(page.getByText("Run the synthetic command").first()).toBeVisible();
  for (const place of [composer(), answerField(), page.getByText(/^Answer 0 for/)]) {
    await userEvent.click(place);
    await userEvent.keyboard("{Enter}");
  }
  await settle();
  expect(detect).not.toHaveBeenCalled();
  expect(app.bridge.arm).not.toHaveBeenCalled();
});
