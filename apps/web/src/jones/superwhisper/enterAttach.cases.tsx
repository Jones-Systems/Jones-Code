// Runs inside questionNavigation.browser.test.tsx, which mocks the connection for these cases.
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { userInputDraftKey } from "@t3tools/client-runtime/state/thread-requests";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { useComposerDraftStore } from "~/composerDraftStore";
import { usePendingUserInputAnswers } from "~/questionAttachments";
import { useRightPanelStore } from "~/rightPanelStore";
import { ENVIRONMENT_ID, type FakeThread } from "../../../test/fakeEnvironment";
import { act, stubGlobal } from "../../../test/render";
import { makeQuestion } from "../questionAnswer/questionAppFixtures";
import type { RespondToUserInput } from "../questionAnswer/submitUserInputResponse";
import * as enter from "./enterAppFixtures";
import { finishQuestionFill } from "./finishQuestionFill";
import { useSuperwhisperStore } from "./superwhisperStore";
import { armFixture, deliveryFixture } from "./superwhisperTestFixtures";

const { button, click, keys, multi, newThread, openRecording, pick, single, text } = enter;
const { holdEnter, inAnswer, inComposer, onMessages, pressEnter, startApp, visible } = enter;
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

it.each(["over a thread and side chat", "on the Settings page"])(
  "Enter in the dock's empty answer box %s records only for the dock's open question",
  async (where) => {
    const main = newThread(single(1));
    const side = { ...newThread(), sideChatOf: main.id, olderSettled: true as const };
    const waiting = newThread(single(7), single(8));
    const detect = enter.recording();
    const settings = where === "on the Settings page";
    await using app = await openRecording(
      [main, side, waiting],
      detect,
      settings ? "/settings/general" : undefined,
    );
    if (settings) {
      await expect.element(enter.composer()).not.toBeInTheDocument();
    } else {
      const mainRef = scopeThreadRef(ENVIRONMENT_ID, main.id);
      await act(() => useRightPanelStore.getState().openThread(mainRef, side.id));
      await visible(enter.messages(side));
    }
    await enter.showQuestionDock(app, waiting);
    await pick(["Option 7B"], "Option 8A");
    const field = await enter.dockAnswer();
    await click(field);
    expect(document.activeElement).toBe(field);
    const before = enter.state();

    await holdEnter();
    await app.armed(enter.questionTarget(waiting, "q-8"));
    await enter.settle();
    expect(enter.state()).toEqual(before);
    expect(detect).toHaveBeenCalledOnce();
    expect(app.bridge.cancel).not.toHaveBeenCalled();
  },
);

it.each(["empty answer box", "mouse-focused option", "failed check"])(
  "Enter in the popped-out question handles a %s in that window",
  async (scenario) => {
    const waiting = newThread(single(7), single(8));
    const detect = enter.recording();
    await using app = await openRecording([newThread(single(1)), waiting], detect);
    using _panelBridge = stubGlobal("jonesAttentionPopout", { onClosed: () => () => {} });
    using _desktop = stubGlobal("desktopBridge", {
      ...window.desktopBridge,
      allowThreadPopout: vi.fn(async () => {}),
      revealThreadPopout: vi.fn(async () => {}),
    });
    using open = vi.spyOn(window, "open");
    await enter.showQuestionDock(app, waiting, true);
    const child = await vi.waitFor(() => {
      const view: Window | null | undefined = open.mock.results[0]?.value;
      expect(view).toBeTruthy();
      return view!;
    });
    const field = await enter.dockAnswer(child.document);
    const view = field.ownerDocument.defaultView!;
    if (scenario === "mouse-focused option") {
      const option = child.document.querySelector<HTMLButtonElement>(
        '[data-pending-user-input-card] [role="group"] button[aria-pressed]',
      )!;
      await act(() => {
        option.dispatchEvent(new view.PointerEvent("pointerdown", { bubbles: true }));
        option.focus();
        option.click();
      });
      await vi.waitFor(() =>
        expect(child.document.activeElement?.textContent).toContain("Option 8A"),
      );
    } else {
      await act(() => field.focus());
      expect(child.document.activeElement).toBe(field);
    }
    const press = () =>
      act(() => {
        const focused = child.document.activeElement!;
        focused.dispatchEvent(
          new view.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
        focused.dispatchEvent(new view.KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
      });

    if (scenario === "failed check") detect.mockRejectedValueOnce(new Error("Unreadable"));
    await press();
    if (scenario === "failed check") {
      await vi.waitFor(() => {
        const notice = field
          .closest('[data-slot="attention-input-body"]')
          ?.querySelector('[data-slot="superwhisper-enter-cue"]');
        expect(notice?.textContent ?? "").toContain("Couldn't check for a Superwhisper recording");
        expect(notice?.getAttribute("role")).toBe("status");
        expect(notice?.checkVisibility()).toBe(true);
      });
      await app.armed();
    } else {
      await app.armed(
        enter.questionTarget(waiting, scenario === "mouse-focused option" ? "q-8" : "q-7"),
      );
    }
    expect(enter.state()).toMatchObject({ sent: [], notices: 0 });
    expect(detect).toHaveBeenCalledOnce();
  },
);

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
    // The first thread takes no other capture either, and says so once it has its recording.
    await app.open(app.thread);
    await onMessages(app);
    const notice = /^This thread already has a recording\./;
    await enter.expectEnter(app, ["thread", second.id], stage === "waits" ? {} : { notice });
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

/** Superwhisper stays connected through whole runs of the app, which share only its storage. */
function freshRecorder(): Disposable {
  const reset = () => useSuperwhisperStore.getState().resetForTests();
  reset();
  return { [Symbol.dispose]: reset };
}
const dismiss = () => click(button("Dismiss notification"));

it("after a restart, the thread that was waiting says its recording was not attached", async () => {
  using _recorder = freshRecorder();
  const [thread, idle] = [newThread(), newThread()];
  const lost = text(/^Jones Code closed before the transcript arrived\./);
  {
    await using _run = await startApp([thread]);
    await click(button("Consume Superwhisper recording"));
    await visible(enter.waiting());
  }
  // Until it is dismissed, the notice also survives another restart.
  for (const _restart of [1, 2]) {
    await using run = await startApp([idle, thread]);
    await visible(lost);
    await visible(text("Superwhisper recording not attached"));
    if (_restart === 1) continue;
    await click(button(thread.title).last());
    await visible(enter.messages(thread));
    expect(run.router.state.location.pathname).toContain(thread.id);
    await dismiss();
    await expect.element(lost).not.toBeInTheDocument();
  }
  await using _run = await startApp([thread]);
  await enter.settle();
  await expect.element(lost).not.toBeInTheDocument();
});

it.each([
  ["archived", "Superwhisper recording kept in draft", /^This thread is archived, .* Unarchive it/],
  [
    "deleted",
    "Couldn't send Superwhisper recording",
    /^This thread was deleted\..*in Superwhisper/,
  ],
] as const)(
  "a transcript for a thread that was %s says where it went",
  async (removal, title, where) => {
    using _recorder = freshRecorder();
    const removed = newThread();
    const questioned = newThread(single(1));
    const ref = scopeThreadRef(ENVIRONMENT_ID, removed.id);
    await using run = await startApp([
      newThread(),
      { ...removed, [removal]: true },
      { ...questioned, [removal]: true },
    ]);
    const shared = { environmentId: ENVIRONMENT_ID, label: removed.title };
    // Its question still waits for an answer on the server.
    const question = { requestId: questioned.runtimeRequests![0]!.id, questionId: "q-1" };
    const targets = [
      { kind: "thread", threadId: removed.id, ...shared },
      { kind: "question", threadId: questioned.id, ...question, ...shared },
    ] as const;
    for (const target of targets) {
      const delivery = {
        ...deliveryFixture(target, `${removal}-${target.kind}`),
        armId: target.kind,
      };
      await act(() =>
        run.emit({ type: "delivery-ready", delivery: { ...delivery, folderId: target.kind } }),
      );
      await visible(text(title));
      await visible(text(where));
      await visible(text(removed.title));
      await vi.waitFor(() => expect(run.bridge.acknowledgeDelivery).toHaveBeenCalledOnce());
      run.bridge.acknowledgeDelivery.mockClear();
      const draft = useComposerDraftStore
        .getState()
        .getComposerDraft({ ...ref, threadId: ThreadId.make(target.threadId) });
      expect(draft?.prompt).toBe(removal === "archived" ? delivery.text : undefined);
      await dismiss();
      await expect.element(text(where)).not.toBeInTheDocument();
    }
    expect(enter.sent()).toEqual([]);
  },
);

it.each([
  ["archived", "pending", "Couldn't send your answers. They're still filled in."],
  ["archived", "cancelled", "Superwhisper recording kept in draft"],
  ["deleted", "pending", "Couldn't send Superwhisper recording"],
] as const)(
  "answers whose thread is %s before they are sent stay there, with the question %s",
  async (removal, status, title) => {
    const thread = newThread(single(1));
    const [request] = thread.runtimeRequests!;
    const runtimeRequests = [{ ...request!, status }];
    await using _run = await startApp([
      newThread(),
      { ...thread, runtimeRequests, [removal]: true },
    ]);
    const ids = { environmentId: ENVIRONMENT_ID, threadId: thread.id, requestId: request!.id };
    const key = userInputDraftKey(ENVIRONMENT_ID, thread.id, request!.id);
    usePendingUserInputAnswers.setState({ [key]: { "q-1": { customAnswer: "Blue." } } });
    const respondToUserInput = vi.fn<RespondToUserInput>();
    const fill = { ...ids, answers: { "q-1": "Blue." }, shared: false, label: thread.title };
    await act(() => finishQuestionFill(fill, { respondToUserInput }));
    await visible(text(title));
    await visible(text(thread.title));
    await visible(text(removal === "archived" ? /Unarchive it/ : /^This thread was deleted\./));
    expect(respondToUserInput).not.toHaveBeenCalled();
    const draft = useComposerDraftStore
      .getState()
      .getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, thread.id));
    expect(draft?.prompt).toBe(status === "cancelled" ? "Blue." : undefined);
    await dismiss();
  },
);
