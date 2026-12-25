/* oxlint-disable t3code/no-untranslated-copy -- test-only popover text */
// Runs inside questionNavigation.browser.test.tsx, which mocks the connection for these cases.
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { useRightPanelStore } from "~/rightPanelStore";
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
  questionTarget,
  recording,
  settle,
  threadTarget,
  type Detect,
} from "./enterAppFixtures";
import { useSuperwhisperStore } from "./superwhisperStore";
import { armFixture } from "./superwhisperTestFixtures";

const waiting = () =>
  page.getByRole("button", { name: "Waiting for Superwhisper recording. Click to cancel." });
const option = (name: string) => page.getByRole("button", { name: new RegExp(`Option ${name}`) });

it.each([
  ["the empty composer", "thread", () => userEvent.click(composer())],
  ["the empty answer field", "question", () => userEvent.click(answerField())],
  ["the thread's messages", "question", (thread: FakeThread) => userEvent.click(messages(thread))],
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
  await using app = await openRecording([thread], recording());
  await focus(thread);
  await pressEnter();
  await vi.waitFor(() =>
    expect(app.targets()).toEqual([
      kind === "thread" ? threadTarget(thread) : questionTarget(thread, "q-1"),
    ]),
  );
  await settle();
  await pressEnter();
  await settle();
  expect(app.bridge.arm).toHaveBeenCalledOnce();
  expect(app.bridge.cancel).not.toHaveBeenCalled();
  expect(consequences()).toEqual([]);
  await expect.element(cue()).not.toBeInTheDocument();
});

it("Enter does not cancel a capture that is still starting", async () => {
  const thread = threadWithHistory("enter-starting", 1);
  await using app = await openRecording([thread], recording());
  const starting = Promise.withResolvers<ReturnType<typeof armFixture>>();
  app.bridge.arm.mockReturnValueOnce(starting.promise);
  await userEvent.click(composer());
  await pressEnter();
  await expect
    .element(page.getByRole("button", { name: "Starting Superwhisper capture. Click to cancel." }))
    .toBeVisible();
  await pressEnter();
  await act(() => starting.resolve(armFixture(app.bridge.arm.mock.calls[0]![0].target)));
  await expect.element(waiting()).toBeVisible();
  expect(app.bridge.cancel).not.toHaveBeenCalled();
});

// A desktop that predates the queue answers "none" while the first capture waits or records.
it.each([
  ["waits", "reports the recording", recording],
  ["waits", "reports none", noRecording],
  ["holds the recording", "reports the recording", recording],
  ["holds the recording", "reports none", noRecording],
] as const)(
  "Enter in a second thread queues it while the first %s and the desktop %s",
  async (stage, answer, later) => {
    const name = `enter-queue-${stage.length}-${answer.length}`;
    const first = threadWithHistory(`${name}-a`, 1);
    const second = interruptedThread(`${name}-b`);
    const detect = recording();
    await using app = await openRecording([first, second], detect);
    await userEvent.click(messages(first));
    await pressEnter();
    await expect.element(waiting()).toBeVisible();
    if (stage !== "waits") {
      const [arm] = Object.values(useSuperwhisperStore.getState().armsById);
      await act(() => useSuperwhisperStore.getState().upsertArm({ ...arm!, state: "bound" }));
    }
    detect.mockImplementation(later());
    await app.open(second);
    await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();
    await userEvent.click(composer());
    await pressEnter();
    await vi.waitFor(() =>
      expect(app.targets()).toEqual([threadTarget(first), threadTarget(second)]),
    );
    // Neither thread takes another capture.
    await pressEnter();
    await app.open(first);
    await userEvent.click(messages(first));
    await pressEnter();
    await settle();
    expect(app.bridge.arm).toHaveBeenCalledTimes(2);
    expect(consequences()).toEqual([]);
  },
);

it("a thread keeps one capture, whichever of its fields Enter is pressed in", async () => {
  const thread = threadWithQuestions("enter-one-capture", [makeQuestion(1)]);
  await using app = await openRecording([thread], recording());
  await userEvent.click(answerField());
  await pressEnter();
  await vi.waitFor(() => expect(app.targets()).toEqual([questionTarget(thread, "q-1")]));
  await settle();
  await userEvent.click(composer());
  await pressEnter();
  await expect.element(page.getByText(/^This thread already has a recording\./)).toBeVisible();
  expect(app.bridge.arm).toHaveBeenCalledOnce();
  expect(consequences()).toEqual([]);
});

it.each([2, 3])(
  "Enter after picking an answer with the mouse records the next of %i questions",
  async (count) => {
    const thread = threadWithQuestions(
      `enter-picked-${count}`,
      Array.from({ length: count }, (_, index) => makeQuestion(index + 1)),
    );
    await using app = await openRecording([thread], recording());
    await userEvent.click(option("1A"));
    await expect.element(page.getByText(`2/${count}`)).toBeVisible();
    await pressEnter();
    await vi.waitFor(() => expect(app.targets()).toEqual([questionTarget(thread, "q-2")]));
    await pressEnter();
    await settle();
    await expect.element(page.getByText(`2/${count}`)).toBeVisible();
    await expect.element(option("2A")).toHaveAttribute("aria-pressed", "false");
    expect(answersSent()).toEqual([]);
  },
);

it("Enter after a mouse pick records for a multiple choice and keeps the pick", async () => {
  const thread = threadWithQuestions("enter-picked-multiple", [
    makeQuestion(1, { multiSelect: true }),
    makeQuestion(2),
  ]);
  await using app = await openRecording([thread], recording());
  await userEvent.click(option("1A"));
  await expect.element(option("1A")).toHaveFocus();
  await holdEnter();
  await vi.waitFor(() => expect(app.targets()).toEqual([questionTarget(thread, "q-1")]));
  await settle();
  await holdEnter();
  await settle();
  await expect.element(option("1A")).toHaveAttribute("aria-pressed", "true");
  await expect.element(page.getByText("1/2")).toBeVisible();
  expect(app.bridge.arm).toHaveBeenCalledOnce();
  expect(answersSent()).toEqual([]);
});

// The browser, phones and an idle recorder all keep the card's ordinary keys after a mouse pick.
it.each([
  ["nothing recording", noRecording()],
  ["a desktop without the check", undefined],
] as const)("with %s, the keyboard carries on from a mouse pick", async (name, detect) => {
  const thread = threadWithQuestions(`enter-picked-keys-${name.length}`, [
    makeQuestion(1, { multiSelect: true }),
    makeQuestion(2),
    makeQuestion(3),
  ]);
  await using app = await openRecording([thread], detect);
  await userEvent.click(option("1A"));
  await userEvent.keyboard(" ");
  await expect.element(option("1A")).toHaveAttribute("aria-pressed", "false");
  await userEvent.click(option("1A"));
  await pressEnter();
  await expect.element(option("1A")).toHaveAttribute("aria-pressed", "false");
  await userEvent.keyboard("{Tab}");
  await expect.element(option("1B")).toHaveFocus();

  // A pick that moves on leaves focus on the next question's first option.
  await userEvent.click(page.getByRole("button", { name: /^Question 2 of/ }));
  await userEvent.click(option("2B"));
  await expect.element(option("3A")).toHaveFocus();
  await userEvent.keyboard("blue");
  await expect.element(option("3A")).toHaveFocus();
  await pressEnter();
  await expect.element(option("3A")).toHaveAttribute("aria-pressed", "true");
  await expect.element(composer()).toHaveTextContent("");
  expect(consequences().filter(({ type }) => type.startsWith("message."))).toEqual([]);
  expect(app.bridge.arm).not.toHaveBeenCalled();
});

it("the keyboard still answers one question after another", async () => {
  const thread = threadWithQuestions("enter-keyboard", [makeQuestion(1), makeQuestion(2)]);
  const detect = recording();
  await using _app = await openRecording([thread], detect);
  await userEvent.click(answerField());
  await userEvent.keyboard("{Shift>}{Tab}{/Shift}{Shift>}{Tab}{/Shift}");
  await expect.element(option("1A")).toHaveFocus();
  await pressEnter();
  await expect.element(option("2A")).toHaveFocus();
  await pressEnter();
  await vi.waitFor(() => expect(answersSent()).toHaveLength(1));
  expect(detect).not.toHaveBeenCalled();
});

it("Enter records for the thread when the question takes no written answer", async () => {
  const thread = threadWithQuestions("enter-choice-only", [
    makeQuestion(1, { allowCustomAnswer: false }),
  ]);
  await using app = await openRecording([thread], recording());
  await userEvent.click(messages(thread));
  await pressEnter();
  await vi.waitFor(() => expect(app.targets()).toEqual([threadTarget(thread)]));
  expect(answersSent()).toEqual([]);
});

it("Enter after a mouse pick records for the thread when no written answer is taken", async () => {
  const choice = { allowCustomAnswer: false, multiSelect: true };
  const thread = threadWithQuestions("enter-choice-picked", [makeQuestion(1, choice)]);
  await using app = await openRecording([thread], recording());
  await userEvent.click(option("1A"));
  await holdEnter();
  await vi.waitFor(() => expect(app.targets()).toEqual([threadTarget(thread)]));
  await expect.element(option("1A")).toHaveAttribute("aria-pressed", "true");
  expect(answersSent()).toEqual([]);
});

it.each([
  [600, "thread"],
  [420, "thread"],
  [600, "question"],
  [420, "question"],
] as const)("at %i px wide, Enter on the page records for the %s", async (width, kind) => {
  const name = `enter-${width}-${kind}`;
  const thread =
    kind === "thread" ? threadWithHistory(name, 1) : threadWithQuestions(name, [makeQuestion(1)]);
  await using app = await openRecording([thread], recording(), width);
  await userEvent.click(messages(thread));
  await expect
    .element(page.getByRole("button", { name: "Consume Superwhisper recording" }))
    .not.toBeInTheDocument();
  await pressEnter();
  await vi.waitFor(() =>
    expect(app.targets()).toEqual([
      kind === "thread" ? threadTarget(thread) : questionTarget(thread, "q-1"),
    ]),
  );
  // The collapsed composer has no idle button, but it shows the capture.
  if (kind === "thread") await expect.element(waiting()).toBeVisible();
});

it("a popover opened by hovering leaves Enter to the recording", async () => {
  const thread = threadWithHistory("enter-hover", 1);
  await using app = await openRecording([thread], recording());
  await using _popover = await render(
    <Popover>
      <PopoverTrigger openOnHover delay={0} className="fixed top-0 left-0 z-50">
        Hover me
      </PopoverTrigger>
      <PopoverPopup>Hover details</PopoverPopup>
    </Popover>,
  );
  await userEvent.click(messages(thread));
  await userEvent.hover(page.getByText("Hover me"));
  await expect.element(page.getByText("Hover details")).toBeVisible();
  await pressEnter();
  await vi.waitFor(() => expect(app.targets()).toEqual([threadTarget(thread)]));
});

it("Enter records only for the pane being read", async () => {
  const main = threadWithHistory("enter-pane-main", 1);
  // The shell loaded by the file's first test stays; a family read serves a side chat added later.
  const side = {
    ...threadWithHistory("enter-pane-side", 1),
    sideChatOf: main.id,
    olderSettled: true as const,
  };
  await using app = await openRecording([main, side], recording());
  await act(() =>
    useRightPanelStore
      .getState()
      .openThread({ environmentId: ENVIRONMENT_ID, threadId: main.id }, side.id),
  );
  await userEvent.click(messages(side));
  await pressEnter();
  await vi.waitFor(() => expect(app.targets()).toEqual([threadTarget(side)]));
  await userEvent.click(messages(main));
  await pressEnter();
  await vi.waitFor(() => expect(app.targets()).toEqual([threadTarget(side), threadTarget(main)]));
});

it("Enter keeps moving on during a question's recording, without marking the next question", async () => {
  const thread = threadWithQuestions("enter-advance", [makeQuestion(1), makeQuestion(2)]);
  await using app = await openRecording([thread], recording());
  await userEvent.click(answerField());
  await pressEnter();
  await vi.waitFor(() => expect(app.bridge.arm).toHaveBeenCalledOnce());
  await expect.element(page.getByText("1/2")).toBeVisible();
  await settle();
  await pressEnter();
  await expect.element(page.getByText("2/2")).toBeVisible();
  await pressEnter();
  await settle();
  await expect
    .element(page.getByRole("button", { name: "Answer this one from here" }))
    .toBeVisible();
  expect(app.bridge.arm).toHaveBeenCalledOnce();
  expect(app.bridge.cancel).not.toHaveBeenCalled();
});

it.each([true, false])(
  "Enter does nothing if the question or thread changes during the check (recording: %s)",
  async (available) => {
    const thread = threadWithQuestions(`enter-moved-${available}`, [
      makeQuestion(1),
      makeQuestion(2),
    ]);
    const other = threadWithHistory(`enter-moved-${available}-other`, 1);
    const answers = [
      Promise.withResolvers<{ available: boolean }>(),
      Promise.withResolvers<{ available: boolean }>(),
    ] as const;
    const detect = vi.fn<Detect>();
    for (const { promise } of answers) detect.mockReturnValueOnce(promise);
    await using app = await openRecording([thread, other], detect);
    await userEvent.click(answerField());
    await pressEnter();
    await userEvent.click(page.getByRole("button", { name: /^Question 2 of/ }));
    await expect.element(page.getByText("2/2")).toBeVisible();
    await act(() => answers[0].resolve({ available }));
    await settle();
    await expect.element(page.getByText("2/2")).toBeVisible();

    await userEvent.click(messages(thread));
    await pressEnter();
    expect(detect).toHaveBeenCalledTimes(2);
    await app.open(other);
    await act(() => answers[1].resolve({ available }));
    await settle();
    expect(app.bridge.arm).not.toHaveBeenCalled();
    expect(consequences()).toEqual([]);
  },
);

it("a second Enter in the composer during the question's check never arms both", async () => {
  const thread = threadWithQuestions("enter-both", [makeQuestion(1)]);
  const answer = Promise.withResolvers<{ available: boolean }>();
  const detect = vi.fn<Detect>(() => answer.promise);
  await using app = await openRecording([thread], detect);
  await userEvent.click(answerField());
  await pressEnter();
  await userEvent.click(composer());
  await pressEnter();
  await act(() => answer.resolve({ available: true }));
  await vi.waitFor(() => expect(app.targets()).toEqual([questionTarget(thread, "q-1")]));
  await settle();
  expect(app.bridge.arm).toHaveBeenCalledOnce();
  expect(detect).toHaveBeenCalledOnce();
});

it("text typed while the check runs keeps the recording and the message apart", async () => {
  const thread = threadWithHistory("enter-typed-late", 1);
  const answer = Promise.withResolvers<{ available: boolean }>();
  await using app = await openRecording(
    [thread],
    vi.fn<Detect>(() => answer.promise),
  );
  await userEvent.click(composer());
  await pressEnter();
  await userEvent.keyboard("typed");
  await expect.element(composer()).toHaveTextContent("typed");
  await act(() => answer.resolve({ available: true }));
  await settle();
  expect(app.bridge.arm).not.toHaveBeenCalled();
  expect(consequences()).toEqual([]);
});
