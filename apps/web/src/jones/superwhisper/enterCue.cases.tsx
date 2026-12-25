/* oxlint-disable t3code/no-untranslated-copy -- test-only popover text */
// Runs inside questionNavigation.browser.test.tsx, which mocks the connection for these cases.
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { TurnItemId, NodeId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentSession, sessionHasScope } from "~/state/session";
import { ENVIRONMENT_ID, threadWithHistory, type FakeThread } from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";
import { makeQuestion, threadWithQuestions } from "../questionAnswer/questionAppFixtures";
import {
  answerField,
  answersSent,
  composer,
  consequences,
  cue,
  holdEnter,
  interruptedThread,
  messages,
  noRecording,
  openRecording,
  pressEnter,
  recording,
  settle,
  type Detect,
} from "./enterAppFixtures";
import { useSuperwhisperStore } from "./superwhisperStore";
import { bridgeFixture } from "./superwhisperTestFixtures";

const unknownCue = () => page.getByText("Couldn't check for a Superwhisper recording");
const cardToggle = () =>
  document.querySelector<HTMLButtonElement>("[data-pending-user-input-toggle]")!;

function awaitingApproval(asking: FakeThread): FakeThread {
  const request = asking.runtimeRequests![0]!;
  const item = asking.items.at(-1)!;
  const requestId = RuntimeRequestId.make(`${asking.id}-command`);
  const nodeId = NodeId.make(requestId);
  return {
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
}

it("a pending approval keeps the recording out and says so, wherever Enter is pressed", async () => {
  const thread = awaitingApproval(threadWithQuestions("cue-approval", [makeQuestion(1)]));
  const detect = recording();
  await using app = await openRecording([thread], detect);
  await expect.element(page.getByText("Run the synthetic command").first()).toBeVisible();
  let presses = 0;
  for (const place of [composer(), answerField(), messages(thread)]) {
    await userEvent.click(place);
    await pressEnter();
    presses += 1;
    await vi.waitFor(() => expect(detect).toHaveBeenCalledTimes(presses));
    await expect
      .element(
        page.getByText(
          "This thread is waiting for your approval. Answer it, then press Enter again.",
        ),
      )
      .toBeVisible();
  }
  // Repeated presses replace the notice.
  expect(cue().elements()).toHaveLength(1);
  expect(app.bridge.arm).not.toHaveBeenCalled();
  expect(consequences()).toEqual([]);
});

it.each([
  ["running", recording],
  ["not running", noRecording],
] as const)(
  "a button the mouse left focused is pressed again only with a recording %s",
  async (state, make) => {
    const thread = threadWithQuestions(`cue-control-${state.length}`, [makeQuestion(1)]);
    const detect = make();
    await using app = await openRecording([thread], detect);
    await userEvent.click(cardToggle());
    expect(cardToggle().dataset.pendingUserInputToggle).toBe("collapsed");
    await holdEnter();
    await vi.waitFor(() => expect(detect).toHaveBeenCalledOnce());
    await settle();
    if (state === "running") {
      await expect
        .element(page.getByText(/^Enter was still on a button you clicked\./))
        .toBeVisible();
      expect(cardToggle().dataset.pendingUserInputToggle).toBe("collapsed");
    } else {
      expect(cardToggle().dataset.pendingUserInputToggle).toBe("expanded");
      await expect.element(cue()).not.toBeInTheDocument();
    }
    expect(app.bridge.arm).not.toHaveBeenCalled();
  },
);

const failing = () => vi.fn<Detect>(async () => Promise.reject(new Error("Unreadable")));

it.each([
  ["running", recording, 0],
  ["unknown", failing, 0],
  ["not running", noRecording, 1],
] as const)(
  "with a recording %s, Enter held on the Send that Continue left focused sends at most once",
  async (state, make, sent) => {
    const multiple = { multiSelect: true };
    const thread = threadWithQuestions(`cue-continue-${state.length}`, [
      makeQuestion(1, multiple),
      makeQuestion(2, multiple),
    ]);
    await using app = await openRecording([thread], make());
    await userEvent.click(page.getByRole("button", { name: /^Question 2 of/ }));
    await userEvent.click(page.getByRole("button", { name: /Option 2A/ }));
    await userEvent.click(page.getByRole("button", { name: /^Question 1 of/ }));
    await userEvent.click(page.getByRole("button", { name: /Option 1A/ }));
    await userEvent.click(page.getByRole("button", { name: "Continue" }));
    await expect.element(page.getByRole("button", { name: "Send", exact: true })).toHaveFocus();
    await holdEnter();
    if (state === "running") await expect.element(cue()).toBeVisible();
    if (state === "unknown") await expect.element(unknownCue()).toBeVisible();
    await settle();
    expect(answersSent()).toHaveLength(sent);
    expect(app.bridge.arm).not.toHaveBeenCalled();
  },
);

it.each([
  ["running", 0],
  ["not running", 1],
] as const)(
  "Enter on a clicked button survives another key during the check, recording %s",
  async (state, presses) => {
    const thread = threadWithHistory(`cue-late-key-${state.length}`, 1);
    const answer = Promise.withResolvers<{ available: boolean }>();
    const pressed = vi.fn();
    await using _app = await openRecording(
      [thread],
      vi.fn<Detect>(() => answer.promise),
    );
    await using _button = await render(
      <button className="fixed top-0 left-0 z-50" onClick={pressed}>
        Click me
      </button>,
    );
    await userEvent.click(page.getByText("Click me"));
    pressed.mockClear();
    await pressEnter();
    await userEvent.keyboard("{Tab}");
    await act(() => answer.resolve({ available: state === "running" }));
    await settle();
    expect(pressed).toHaveBeenCalledTimes(presses);
    if (state === "running") await expect.element(cue()).toBeVisible();
    else await expect.element(cue()).not.toBeInTheDocument();
  },
);

it("an Enter still held from sending a message never presses a button clicked meanwhile", async () => {
  const thread = threadWithHistory("cue-held-over", 1);
  await using _app = await openRecording([thread], recording());
  const pressed = vi.fn();
  await using _button = await render(
    <button className="fixed top-0 left-0 z-50" onClick={pressed}>
      Click me
    </button>,
  );
  await userEvent.fill(composer(), "Ship it");
  await userEvent.keyboard("{Enter>}");
  await vi.waitFor(() => expect(consequences()).toHaveLength(1));
  await userEvent.click(page.getByText("Click me"));
  await userEvent.keyboard("{Enter>5/}");
  await settle();
  expect(pressed).toHaveBeenCalledOnce();
  expect(consequences()).toHaveLength(1);
});

it("Enter on the page says why while the message box holds a message", async () => {
  const thread = threadWithHistory("cue-draft", 1);
  await using app = await openRecording([thread], recording());
  await userEvent.fill(composer(), "Not sent yet");
  await userEvent.click(messages(thread));
  await pressEnter();
  await expect.element(page.getByText(/^The message box isn't empty\./)).toBeVisible();
  expect(app.bridge.arm).not.toHaveBeenCalled();
  expect(consequences()).toEqual([]);
});

it("Enter on the page says why when the thread can't take a message", async () => {
  const thread = threadWithHistory("cue-unavailable", 1);
  await using app = await openRecording([thread], recording());
  const session = environmentSession.sessionStateAtom(ENVIRONMENT_ID);
  const expectOperate = async (allowed: boolean) => {
    await act(() => appAtomRegistry.refresh(session));
    await vi.waitFor(() =>
      expect(sessionHasScope(appAtomRegistry.get(session), AuthOrchestrationOperateScope)).toBe(
        allowed,
      ),
    );
  };
  const serve = globalThis.fetch;
  const readOnly = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const response = await serve(input, init);
    const url = input instanceof Request ? input.url : String(input);
    if (!url.includes("/api/auth/session")) return response;
    return Response.json({ ...(await response.json()), scopes: [AuthOrchestrationReadScope] });
  });
  try {
    await expectOperate(false);
    await userEvent.click(messages(thread));
    await pressEnter();
    await expect
      .element(page.getByText("This thread can't take a new message right now."))
      .toBeVisible();
    expect(app.bridge.arm).not.toHaveBeenCalled();
    expect(consequences()).toEqual([]);
  } finally {
    readOnly.mockRestore();
    // The file's tests share the session.
    await expectOperate(true);
  }
});

it("a popover opened by a click keeps the recording out and says so", async () => {
  const thread = threadWithHistory("cue-popover", 1);
  await using app = await openRecording([thread], recording());
  await using _popover = await render(
    <Popover>
      <PopoverTrigger openOnHover delay={0} className="fixed top-0 left-0 z-50">
        Click me
      </PopoverTrigger>
      <PopoverPopup initialFocus={false}>Clicked details</PopoverPopup>
    </Popover>,
  );
  await userEvent.click(page.getByText("Click me"));
  await expect.element(page.getByText("Clicked details")).toBeVisible();
  await act(() => (document.activeElement as HTMLElement).blur());
  await pressEnter();
  await expect.element(page.getByText(/^A menu or dialog is open\./)).toBeVisible();
  expect(app.bridge.arm).not.toHaveBeenCalled();
});

it("Enter on the page says why while the question is minimized", async () => {
  const thread = threadWithQuestions("cue-minimized", [makeQuestion(1)]);
  await using app = await openRecording([thread], recording());
  await userEvent.click(cardToggle());
  await userEvent.click(messages(thread));
  await pressEnter();
  await expect.element(page.getByText(/^The question is minimized\./)).toBeVisible();
  expect(app.bridge.arm).not.toHaveBeenCalled();
});

const failures = [
  ["fails", failing],
  ["stalls", () => vi.fn<Detect>(() => new Promise(() => {}))],
] as const;

it.each(failures)("a check that %s never resumes the thread", async (name, make) => {
  const thread = interruptedThread(`cue-resume-${name}`);
  await using app = await openRecording([thread], make());
  await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();
  await userEvent.click(composer());
  await pressEnter();
  await expect.element(unknownCue(), { timeout: 5_000 }).toBeVisible();
  await settle();
  expect(consequences()).toEqual([]);
  expect(app.bridge.arm).not.toHaveBeenCalled();
});

it.each(failures)("a check that %s never sends the answers", async (name, make) => {
  const thread = threadWithQuestions(`cue-answer-${name}`, [
    makeQuestion(1, { multiSelect: true }),
  ]);
  await using _app = await openRecording([thread], make());
  await userEvent.click(page.getByRole("button", { name: /Option 1A/ }));
  await userEvent.click(answerField());
  await pressEnter();
  await expect.element(unknownCue(), { timeout: 5_000 }).toBeVisible();
  await settle();
  expect(answersSent()).toEqual([]);
});

it("without a recording, Enter resumes the thread once and shows nothing", async () => {
  const thread = interruptedThread("cue-none-resume");
  const detect = noRecording();
  await using _app = await openRecording([thread], detect);
  await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();
  await userEvent.click(composer());
  await pressEnter();
  await vi.waitFor(() => expect(consequences()).toHaveLength(1));
  await settle();
  expect(consequences()).toHaveLength(1);
  expect(detect).toHaveBeenCalledOnce();
  await expect.element(cue()).not.toBeInTheDocument();
  await expect.element(unknownCue()).not.toBeInTheDocument();
});

it("without a recording, Enter in the answer field advances and sends exactly once", async () => {
  const multiple = { multiSelect: true };
  const thread = threadWithQuestions("cue-none-answer", [
    makeQuestion(1, multiple),
    makeQuestion(2, multiple),
  ]);
  await using app = await openRecording([thread], noRecording());
  for (const number of [1, 2]) {
    await expect.element(page.getByText(`${number}/2`)).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: new RegExp(`Option ${number}A`) }));
    await userEvent.click(answerField());
    await pressEnter();
  }
  await vi.waitFor(() => expect(answersSent()).toHaveLength(1));
  await settle();
  expect(answersSent()).toHaveLength(1);
  expect(app.bridge.arm).not.toHaveBeenCalled();
});

it("typing, sending and the keyboard's own presses run no check and show nothing", async () => {
  const thread = threadWithQuestions("cue-ordinary", [
    makeQuestion(1),
    makeQuestion(2, { multiSelect: true }),
  ]);
  const detect = recording();
  await using app = await openRecording([thread], detect);
  await userEvent.fill(answerField(), "Blue.");
  await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
  await expect.element(answerField()).toHaveValue("Blue.\n");
  await pressEnter();
  await expect.element(page.getByText("2/2")).toBeVisible();
  const option = page.getByRole("button", { name: /Option 2A/ });
  await userEvent.keyboard("{Shift>}{Tab}{/Shift}{Shift>}{Tab}{/Shift}");
  await expect.element(option).toHaveFocus();
  await pressEnter();
  await expect.element(option).toHaveAttribute("aria-pressed", "true");
  await userEvent.fill(composer(), "Ship it");
  await pressEnter();
  await vi.waitFor(() =>
    expect(consequences().map(({ type }) => type)).toEqual(["message.dispatch"]),
  );
  expect(detect).not.toHaveBeenCalled();
  expect(app.bridge.arm).not.toHaveBeenCalled();
  await expect.element(cue()).not.toBeInTheDocument();
});

it("modified, repeated and composing Enter and other owners of Enter are left alone", async () => {
  const thread = threadWithHistory("cue-owners", 1);
  const detect = recording();
  await using _app = await openRecording([thread], detect);
  const press = (element: Element, init: KeyboardEventInit) =>
    act(() =>
      element.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }),
      ),
    );
  for (const init of [
    { shiftKey: true },
    { metaKey: true },
    { ctrlKey: true },
    { altKey: true },
    { repeat: true },
    { isComposing: true },
  ]) {
    await press(document.body, init);
  }
  const owner = document.createElement("div");
  document.body.append(owner);
  try {
    for (const markup of [
      "<button data-owner>Other</button>",
      '<a data-owner href="#other">Other</a>',
      "<input data-owner>",
      '<div data-terminal-owner="drawer"><div data-owner tabindex="0"></div></div>',
      '<div role="menu"><div data-owner role="menuitemradio" tabindex="0"></div></div>',
      '<div role="dialog"><button data-owner>Confirm</button></div>',
    ]) {
      owner.innerHTML = markup;
      // The key before Enter was the keyboard's, so the focus is meant.
      await userEvent.keyboard("{Tab}");
      const element = owner.querySelector<HTMLElement>("[data-owner]")!;
      await act(() => element.focus());
      await press(element, {});
    }
  } finally {
    owner.remove();
  }
  expect(detect).not.toHaveBeenCalled();
});

it.each([
  ["a desktop that cannot report recordings", undefined, "ready"],
  ["a Mac without Superwhisper", vi.fn<Detect>(() => new Promise(() => {})), "missing"],
] as const)("%s leaves Enter alone", async (name, detect, status) => {
  const thread = interruptedThread(`cue-absent-${name.length}`);
  await using app = await openRecording([thread], detect);
  const { root } = bridgeFixture();
  await act(() => useSuperwhisperStore.setState({ root: { ...root, status } }));
  await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();
  await userEvent.click(composer());
  await pressEnter();
  await vi.waitFor(() => expect(consequences()).toHaveLength(1));
  expect(app.bridge.arm).not.toHaveBeenCalled();
  if (detect) expect(detect).not.toHaveBeenCalled();
});
