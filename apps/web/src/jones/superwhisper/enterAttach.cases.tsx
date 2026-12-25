// Runs inside questionNavigation.browser.test.tsx, which mocks the connection for these cases.
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { useRightPanelStore } from "~/rightPanelStore";
import { ENVIRONMENT_ID, type FakeThread } from "../../../test/fakeEnvironment";
import { act } from "../../../test/render";
import { makeQuestion } from "../questionAnswer/questionAppFixtures";
import * as enter from "./enterAppFixtures";
import { useSuperwhisperStore } from "./superwhisperStore";
import { armFixture } from "./superwhisperTestFixtures";

const { button, click, keys, multi, newThread, openRecording, pick, single, text } = enter;
const { holdEnter, inAnswer, inComposer, onMessages, pressEnter, visible } = enter;
const blur = () => act(() => (document.activeElement as HTMLElement).blur());
const choiceOnly = (multiSelect: boolean) =>
  makeQuestion(1, { allowCustomAnswer: false, multiSelect });
const threeQuestions = [single(1), single(2), single(3)];
const pickOne = () => pick(["Option 1A"]);
const pickNext = () => pick(["Option 1A"], "Option 2A");
const narrow =
  (width: number): enter.Go =>
  async (app) => {
    await page.viewport(width, 900);
    await onMessages(app);
    await expect.element(button("Consume Superwhisper recording")).not.toBeInTheDocument();
  };

it.each<[string, FakeThread, enter.Go, string, typeof holdEnter?]>([
  ["in the empty message box", newThread(single(1)), inComposer, "thread"],
  ["in the empty answer box", newThread(single(1)), inAnswer, "q-1"],
  ["on the messages", newThread(single(1)), onMessages, "q-1"],
  ["with nothing focused", newThread(single(1)), blur, "q-1"],
  ["by a choice-only question", newThread(choiceOnly(false)), onMessages, "thread"],
  ["in a thread 600 px wide", newThread(), narrow(600), "thread"],
  ["in a thread 420 px wide", newThread(), narrow(420), "thread"],
  ["by a question 600 px wide", newThread(single(1)), narrow(600), "q-1"],
  ["by a question 420 px wide", newThread(single(1)), narrow(420), "q-1"],
  ["after a pick, with two questions left", newThread(...threeQuestions), pickNext, "q-2"],
  ["held after a multiple-choice pick", newThread(multi(1), single(2)), pickOne, "q-1", holdEnter],
  ["held after a choice-only pick", newThread(choiceOnly(true)), pickOne, "thread", holdEnter],
  [
    "under a popover opened by hovering",
    newThread(),
    async (app) => {
      await app.showPopover();
      await onMessages(app);
      await userEvent.hover(text("Open me"));
      await visible(text("Popover details"));
    },
    "thread",
  ],
])("Enter %s records for the right place once", async (_place, thread, go, arms, press) => {
  await using app = await openRecording([thread]);
  await go(app);
  await enter.expectEnter(app, [arms], press && { press });
  // A narrow, collapsed composer has no idle button, but it shows the capture.
  if (arms === "thread") await visible(enter.waiting());
});

it("Enter does not cancel a capture that is still starting", async () => {
  await using app = await openRecording([newThread()]);
  const starting = Promise.withResolvers<ReturnType<typeof armFixture>>();
  app.bridge.arm.mockReturnValueOnce(starting.promise);
  await inComposer();
  await pressEnter();
  await visible(button("Starting Superwhisper capture. Click to cancel."));
  await pressEnter();
  await act(() => starting.resolve(armFixture(app.bridge.arm.mock.calls[0]![0].target)));
  await visible(enter.waiting());
  expect(app.bridge.cancel).not.toHaveBeenCalled();
});

// A desktop that predates the queue answers "none" while the first capture waits or records.
it.each([
  ["waits", "the recording", enter.recording],
  ["waits", "none", enter.noRecording],
  ["holds the recording", "the recording", enter.recording],
  ["holds the recording", "none", enter.noRecording],
])(
  "Enter in a second thread queues it while the first %s and the desktop reports %s",
  async (stage, _answer, later) => {
    const second = enter.interruptedThread();
    const detect = enter.recording();
    await using app = await openRecording([newThread(), second], detect);
    await onMessages(app);
    await pressEnter();
    await visible(enter.waiting());
    if (stage !== "waits") {
      const [arm] = Object.values(useSuperwhisperStore.getState().armsById);
      await act(() => useSuperwhisperStore.getState().upsertArm({ ...arm!, state: "bound" }));
    }
    detect.mockImplementation(later());
    await app.open(second);
    await enter.atResume();
    await enter.expectEnter(app, ["thread", second.id]);
    // The first thread takes no other capture either.
    await app.open(app.thread);
    await onMessages(app);
    await enter.expectEnter(app, ["thread", second.id]);
  },
);

// The browser, phones and an idle recorder all keep the card's ordinary keys after a mouse pick.
it.each([
  ["nothing recording", enter.noRecording()],
  ["a desktop without the check", null],
])("with %s, the keyboard carries on from a mouse pick", async (_name, detect) => {
  await using app = await openRecording([newThread(multi(1), single(2), single(3))], detect);
  await pickOne();
  await keys(" ");
  await vi.waitFor(() => expect(enter.state().picked).toEqual([]));
  await pickOne();
  await pressEnter();
  await vi.waitFor(() => expect(enter.state().picked).toEqual([]));
  await keys("{Tab}");
  await expect.element(enter.option("1B")).toHaveFocus();
  // A pick that moves on leaves focus on the next question's first option.
  await pick(["Question 2 of", "Option 2B"], "Option 3A");
  await keys("blue");
  await expect.element(enter.option("3A")).toHaveFocus();
  await pressEnter();
  await expect.element(enter.option("3A")).toHaveAttribute("aria-pressed", "true");
  await expect.element(enter.composer()).toHaveTextContent("");
  expect(enter.sent()).not.toContain("message.dispatch");
  await app.armed();
});

it("Enter records only for the pane being read", async () => {
  const main = newThread();
  // The shell loaded by the file's first test stays; a family read serves a side chat added later.
  const side = { ...newThread(), sideChatOf: main.id, olderSettled: true as const };
  await using app = await openRecording([main, side]);
  const mainRef = { environmentId: ENVIRONMENT_ID, threadId: main.id };
  await act(() => useRightPanelStore.getState().openThread(mainRef, side.id));
  await click(enter.messages(side));
  await pressEnter();
  await app.armed(side.id);
  await onMessages(app);
  await pressEnter();
  await app.armed(side.id, "thread");
});

it("Enter keeps moving on during a question's recording, without marking the next question", async () => {
  await using app = await openRecording([newThread(single(1), single(2))]);
  await inAnswer();
  await pressEnter();
  await app.armed("q-1");
  await visible(text("1/2"));
  await enter.settle();
  await pressEnter();
  await visible(text("2/2"));
  await enter.expectEnter(app, ["q-1"]);
  await visible(button("Answer this one from here"));
});

const other = newThread();
const toQuestion2: enter.Go = () => pick(["Question 2 of"]);
const typeLate: enter.Go = async () => {
  await keys("typed");
  await expect.element(enter.composer()).toHaveTextContent("typed");
};
const enterInComposer: enter.Go = async () => {
  await inComposer();
  await pressEnter();
};
const clickBeside: enter.Go = (app) => app.clickBeside();
it.each<[string, boolean, enter.Go, enter.Go, string[], string?]>([
  ["the question changing", true, inAnswer, toQuestion2, []],
  ["the question changing", false, inAnswer, toQuestion2, []],
  ["the thread changing", true, onMessages, (app) => app.open(other), []],
  ["the thread changing", false, onMessages, (app) => app.open(other), []],
  ["Enter in the message box as well", true, inAnswer, enterInComposer, ["q-1"]],
  ["text typed in the message box", true, inComposer, typeLate, []],
  ["Tab from a clicked button", true, clickBeside, () => keys("{Tab}"), [], "Clicked 1"],
  ["Tab from a clicked button", false, clickBeside, () => keys("{Tab}"), [], "Clicked 2"],
])("Enter survives %s during its check (recording: %s)", async (...row) => {
  const [, available, go, meanwhile, arms, clicked] = row;
  const check = Promise.withResolvers<{ available: boolean }>();
  const detect = vi.fn<enter.Detect>(() => check.promise);
  const thread = go === inAnswer ? newThread(single(1), single(2)) : newThread();
  await using app = await openRecording([thread, other], detect);
  await go(app);
  await pressEnter();
  await meanwhile(app);
  const before = enter.state();
  expect(before.sent).toEqual([]);
  await act(() => check.resolve({ available }));
  await enter.settle();
  await app.armed(...arms);
  const shown = clicked ? [clicked] : before.shown;
  const notices = clicked && available ? 1 : 0;
  await vi.waitFor(() => expect(enter.state()).toEqual({ ...before, shown, notices }));
  expect(detect).toHaveBeenCalledOnce();
});
