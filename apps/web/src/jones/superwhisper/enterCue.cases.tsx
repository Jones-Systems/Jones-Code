/* oxlint-disable t3code/no-untranslated-copy -- test-only popover text */
// Runs inside questionNavigation.browser.test.tsx, which mocks the connection for these cases.
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { TurnItemId, NodeId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentSession, sessionHasScope } from "~/state/session";
import { dispatchedCommands, ENVIRONMENT_ID, type FakeThread } from "../../../test/fakeEnvironment";
import { act, fakeTimers } from "../../../test/render";
import { makeQuestion } from "../questionAnswer/questionAppFixtures";
import * as enter from "./enterAppFixtures";
import { useSuperwhisperStore } from "./superwhisperStore";
import { bridgeFixture } from "./superwhisperTestFixtures";

const { button, click, keys, multi, newThread, openRecording, pick, single, text } = enter;
const { holdEnter, inAnswer, inComposer, onMessages, pressEnter, sent, visible } = enter;
const clickedButton = /^A button had focus, so Enter did nothing\./;
const alreadyRecording = /^This thread already has a recording\. It can take another once/;
const failing = () => vi.fn<enter.Detect>(async () => Promise.reject(new Error("Unreadable")));
const stalling = () => vi.fn<enter.Detect>(() => new Promise(() => {}));
const inComposerWithScreenshot: enter.Go = async (app) => {
  await enter.addScreenshot(app);
  await inComposer();
};

// These notice tests repeat a single press after the double-Enter window has elapsed.
const spaced = async () => {
  await act(() => vi.advanceTimersByTimeAsync(601));
};

function awaitingApproval(): FakeThread {
  const asking = newThread(single(1));
  const [request] = asking.runtimeRequests!;
  const item = asking.items.at(-1)!;
  const requestId = RuntimeRequestId.make(`${asking.id}-command`);
  const shared = { nodeId: NodeId.make(requestId) };
  const approval = {
    ...item,
    ...shared,
    id: TurnItemId.make(requestId),
    ordinal: item.ordinal + 1,
    type: "approval_request",
    requestId,
    requestKind: "command",
    prompt: "Run the synthetic command",
  };
  return {
    ...asking,
    runtimeRequests: [request!, { ...request!, ...shared, id: requestId, kind: "command" }],
    items: [...asking.items, approval],
  } as FakeThread;
}

/** Gives the session read access only, until the app closes. The file's tests share it. */
async function loseOperateAccess(app: enter.App) {
  const session = environmentSession.sessionStateAtom(ENVIRONMENT_ID);
  const expectOperate = async (allowed: boolean) => {
    await act(() => appAtomRegistry.refresh(session));
    await vi.waitFor(() => {
      const state = appAtomRegistry.get(session);
      expect(sessionHasScope(state, AuthOrchestrationOperateScope)).toBe(allowed);
    });
  };
  const serve = globalThis.fetch;
  const readOnly = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const response = await serve(input, init);
    const url = input instanceof Request ? input.url : String(input);
    if (!url.includes("/api/auth/session")) return response;
    return Response.json({ ...(await response.json()), scopes: [AuthOrchestrationReadScope] });
  });
  app.defer(async () => {
    readOnly.mockRestore();
    await expectOperate(true);
  });
  await expectOperate(false);
}

const approval = "This thread is waiting for your approval. Answer it, then press Enter again.";
it.each<[string, string | RegExp, FakeThread, enter.Go, string?]>([
  ["in the message box before an approval", approval, awaitingApproval(), inComposer],
  ["in the answer box before an approval", approval, awaitingApproval(), inAnswer],
  ["on the page before an approval", approval, awaitingApproval(), onMessages],
  [
    "on the page with an unsent message",
    /^The message box isn't empty\./,
    newThread(),
    async (app) => {
      await userEvent.fill(enter.composer(), "Not sent yet");
      await onMessages(app);
    },
  ],
  [
    "in a thread that takes no message",
    "This thread can't take a new message right now.",
    newThread(),
    async (app) => {
      await loseOperateAccess(app);
      await onMessages(app);
    },
  ],
  [
    "under a popover opened by a click",
    /^A menu or dialog is open\./,
    newThread(),
    async (app) => {
      await app.showPopover();
      await click(text("Open me"));
      await visible(text("Popover details"));
      await act(() => (document.activeElement as HTMLElement).blur());
    },
  ],
  [
    "by a minimized question",
    /^The question is minimized\./,
    newThread(single(1)),
    async (app) => {
      await click(enter.cardToggle());
      await onMessages(app);
    },
  ],
  [
    "on a clicked button beside a covered chat",
    clickedButton,
    newThread(),
    async (app) => {
      enter.composer().element().closest("form")!.style.visibility = "hidden";
      await app.clickBeside();
    },
  ],
  [
    "in the message box while a question records",
    alreadyRecording,
    newThread(single(1)),
    async (app) => {
      await inAnswer();
      await pressEnter();
      await app.armed("q-1");
      await enter.settle();
      await inComposer();
    },
    "q-1",
  ],
])("Enter %s says why it can't attach", async (_place, notice, thread, go, arms) => {
  await using app = await openRecording([thread]);
  await go(app);
  await enter.expectEnter(app, arms ? [arms] : [], { notice });
});

/** Moves the open thread's capture on, as the desktop reports it. */
const advance = (state: "bound" | "stabilizing" | "delivering") =>
  act(() => {
    const [arm] = Object.values(useSuperwhisperStore.getState().armsById);
    useSuperwhisperStore.getState().upsertArm({ ...arm!, state });
  });

it.each([
  ["in the message box", inComposer, "bound"],
  ["in the message box with a screenshot", inComposerWithScreenshot, "bound"],
  ["in the message box", inComposer, "stabilizing"],
  ["on the messages", onMessages, "delivering"],
] as const)(
  "Enter %s for a second recording says the first is still there (%s, %s)",
  async (_place, go, state) => {
    await using app = await openRecording([newThread()]);
    await inComposer();
    await pressEnter();
    await visible(enter.waiting());
    await advance(state);
    await go(app);
    using _clock = fakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    await enter.expectEnter(app, ["thread"], { notice: alreadyRecording, between: spaced });
  },
);

it("once the recording has ended, Enter presses a clicked button and never resumes", async () => {
  const detect = enter.recording();
  await using app = await openRecording([enter.interruptedThread()], detect);
  await enter.atResume();
  await pressEnter();
  await visible(enter.waiting());
  await advance("stabilizing");
  detect.mockImplementation(enter.noRecording());
  await enter.expectEnter(app, ["thread"]);
  await app.clickBeside();
  await pressEnter();
  await visible(button("Clicked 2"));
  expect(enter.state()).toMatchObject({ sent: [], notices: 0 });
});

const beside: enter.Go = (app) => app.clickBeside();
/** The open thread attached the recording that has stopped. */
const besideOwn: enter.Go = async (app) => {
  await inComposer();
  await pressEnter();
  await visible(enter.waiting());
  await advance("bound");
  await app.clickBeside();
};
it.each<[string, FakeThread, enter.Go, enter.Detect, string[], string, number]>([
  ["records for the thread", newThread(), beside, enter.stopped(), ["thread"], "Clicked 1", 0],
  [
    "records for its question",
    newThread(single(1)),
    beside,
    enter.stopped(),
    ["q-1"],
    "Clicked 1",
    0,
  ],
  ["presses it", newThread(), beside, enter.stopped(true), [], "Clicked 2", 0],
  ["presses it", newThread(), besideOwn, enter.stopped(true), ["thread"], "Clicked 2", 0],
  ["does nothing", newThread(), besideOwn, enter.recording(), ["thread"], "Clicked 1", 1],
])(
  "Enter on a clicked button %s once the recording has stopped",
  async (_does, thread, go, detect, arms, clicked, notices) => {
    await using app = await openRecording([thread], detect);
    await go(app);
    await pressEnter();
    await visible(button(clicked));
    await vi.waitFor(() => expect(enter.state()).toMatchObject({ sent: [], notices }));
    await app.armed(...arms);
    await enter.settle();
    await visible(button(clicked));
  },
);

it("Enter on another thread's option in the dock attaches its unfinished transcript", async () => {
  await using app = await openMousePlace(mousePlaces[3], enter.stopped());
  await enter.expectEnter(app, [app.dockTarget]);
});

const toSend = () =>
  pick(["Question 2 of", "Option 2A", "Question 1 of", "Option 1A", "Continue"], "^Send$");
const toToggle = async () => {
  await click(enter.cardToggle());
  expect(document.activeElement).toBe(enter.cardToggle());
};
const answers = { sent: ["runtime-request.respond"] };
/** Where a click leaves focus, and what Enter does there with nothing recording. */
const mousePlaces = [
  ["the next question's option", () => pick(["Option 1B"], "Option 2A"), answers],
  ["the Send that Continue became", toSend, answers],
  ["the card's toggle", toToggle, { toggle: "expanded" }],
  ["another thread's option in the dock", () => pick(["Option 7B"], "Option 8A"), answers],
] as const;

/** Two questions, and another thread's two in the real dock, with focus where the mouse left it. */
async function openMousePlace([place, go]: (typeof mousePlaces)[number], detect: enter.Detect) {
  const make = go === toSend ? multi : single;
  const other = newThread(single(7), single(8));
  // Closes the app if a step fails.
  await using stack = new AsyncDisposableStack();
  const app = stack.use(await openRecording([newThread(make(1), make(2)), other], detect));
  if (place.endsWith("dock")) await enter.showQuestionDock(app, other);
  await go();
  stack.move();
  return { ...app, dockTarget: enter.questionTarget(other, "q-8") };
}

const between = [
  "{Shift}",
  "{Meta>}c{/Meta}",
  "{Escape}",
  "{PageDown}",
  "{F5}",
  "x",
  "{ArrowDown}",
];
it.each(
  mousePlaces.flatMap((row) => [...between, "{Tab}"].map((key) => [row[0], key, row] as const)),
)(
  "while recording, Enter never presses %s where the mouse left focus, after %s",
  async (place, key, row) => {
    await using app = await openMousePlace(row, enter.recording());
    const left = document.activeElement as HTMLElement;
    await keys(key);
    expect(document.activeElement !== left).toBe(key === "{Tab}");
    // The app putting focus back does not make it the keyboard's.
    await act(() => left.focus());
    const attaches = place === "the next question's option";
    const press = { press: holdEnter };
    if (place.endsWith("dock")) await enter.expectEnter(app, [app.dockTarget], press);
    else if (attaches) await enter.expectEnter(app, ["q-2"], press);
    else await enter.expectEnter(app, [], { ...press, notice: clickedButton });
  },
);

it.each(
  mousePlaces.flatMap((row) => [
    [row[0], "reached again with Tab while recording", row, true] as const,
    [row[0], "held where the mouse left focus with nothing recording", row, false] as const,
  ]),
)("Enter presses %s once, %s", async (_place, _how, row, byKeyboard) => {
  const detect = byKeyboard ? enter.recording() : enter.noRecording();
  await using app = await openMousePlace(row, detect);
  const left = document.activeElement;
  await keys(byKeyboard ? "{Shift>}{Tab}{/Shift}{Tab}" : "x");
  expect(document.activeElement).toBe(left);
  await (byKeyboard ? pressEnter() : holdEnter());
  const pressed = { notices: 0, ...row[2] };
  await vi.waitFor(() => expect(enter.state()).toMatchObject(pressed));
  await enter.settle();
  expect(enter.state()).toMatchObject(pressed);
  await app.armed();
  expect(detect).toHaveBeenCalledTimes(byKeyboard ? 0 : 1);
});

const typeNoAnswer = async () => {
  await click(enter.option("1A"));
  await inAnswer();
};
const twoMulti = () => newThread(multi(1), multi(2));
it.each([
  ["fails", "resumes the thread", failing, enter.interruptedThread(), enter.atResume],
  ["stalls", "resumes the thread", stalling, enter.interruptedThread(), enter.atResume],
  ["fails", "sends a screenshot", failing, newThread(), inComposerWithScreenshot],
  ["stalls", "sends a screenshot", stalling, newThread(), inComposerWithScreenshot],
  ["fails", "sends from the answer box", failing, newThread(multi(1)), typeNoAnswer],
  ["stalls", "sends from the answer box", stalling, newThread(multi(1)), typeNoAnswer],
  ["fails", "presses the Send that Continue became", failing, twoMulti(), toSend],
] as const)("a check that %s never %s", async (_name, _effect, check, thread, go) => {
  await using app = await openRecording([thread], check());
  await go(app);
  if (go === inComposerWithScreenshot && check === failing) {
    using _clock = fakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    await enter.expectEnter(app, [], {
      notice: /^Nothing was sent\./,
      press: holdEnter,
      between: spaced,
    });
  } else {
    await enter.expectEnter(app, [], { notice: /^Nothing was sent\./, press: holdEnter });
  }
});

it("double Enter sends a screenshot even if the recording check fails", async () => {
  await using app = await openRecording([newThread()], failing());
  await inComposerWithScreenshot(app);
  using _clock = fakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  await pressEnter();
  await visible(text("Couldn't check for a Superwhisper recording"));
  expect(sent()).toEqual([]);
  await pressEnter();
  await vi.waitFor(() => expect(sent()).toEqual(["message.dispatch"]));
  await app.armed();
  expect(app.bridge.cancel).not.toHaveBeenCalled();
});

it("while recording, Enter presses a button the arrow keys reached from a clicked one", async () => {
  const detect = enter.recording();
  await using app = await openRecording([newThread()], detect);
  await app.show(
    <ToggleGroup className="fixed top-0 left-0 z-50" defaultValue={["one"]}>
      <Toggle value="one">First choice</Toggle>
      <Toggle value="two">Second choice</Toggle>
    </ToggleGroup>,
  );
  await pick(["First choice"]);
  await keys("{ArrowRight}");
  await expect.element(button("Second choice")).toHaveFocus();
  await pressEnter();
  await expect.element(button("Second choice")).toHaveAttribute("aria-pressed", "true");
  expect(detect).not.toHaveBeenCalled();
});

it("an Enter still held from sending a message never presses a button clicked meanwhile", async () => {
  await using app = await openRecording([newThread()]);
  await userEvent.fill(enter.composer(), "Ship it");
  await keys("{Enter>}");
  await vi.waitFor(() => expect(sent()).toHaveLength(1));
  await app.clickBeside();
  await keys("{Enter>5/}");
  await enter.settle();
  await visible(button("Clicked 1"));
  expect(sent()).toHaveLength(1);
});

it.each([
  ["nothing recording", enter.noRecording(), "ready", 1],
  ["a desktop that cannot report recordings", null, "ready", 0],
  ["a Mac without Superwhisper", stalling(), "missing", 0],
] as const)("with %s, Enter resumes the thread once", async (_name, detect, status, checks) => {
  await using app = await openRecording([enter.interruptedThread()], detect);
  const { root } = bridgeFixture();
  await act(() => useSuperwhisperStore.setState({ root: { ...root, status } }));
  await enter.atResume();
  await pressEnter();
  await vi.waitFor(() => expect(sent()).toHaveLength(1));
  await enter.settle();
  expect(enter.state()).toMatchObject({ sent: ["message.dispatch"], notices: 0 });
  await app.armed();
  if (detect) expect(detect).toHaveBeenCalledTimes(checks);
});

it("without a recording, Enter in the answer box advances and sends exactly once", async () => {
  await using app = await openRecording([twoMulti()], enter.noRecording());
  for (const number of [1, 2]) {
    await visible(text(`${number}/2`));
    await click(enter.option(`${number}A`));
    await inAnswer();
    await pressEnter();
  }
  await vi.waitFor(() => expect(sent()).toHaveLength(1));
  await enter.settle();
  expect(sent()).toEqual(answers.sent);
  await app.armed();
});

it.each(["nothing recording", "typed text"])(
  "Enter in the dock with %s submits only the dock's answer",
  async (mode) => {
    const checking = mode === "nothing recording";
    const detect = checking ? enter.noRecording() : enter.recording();
    const waiting = newThread(multi(7));
    await using app = await openRecording([newThread(single(1)), waiting], detect);
    await enter.showQuestionDock(app, waiting);
    const field = await enter.dockAnswer();
    if (checking) {
      await click(enter.option("7A"));
      await click(field);
    } else {
      await userEvent.fill(page.elementLocator(field), "A typed answer.");
    }

    await holdEnter();
    await vi.waitFor(() => expect(sent()).toEqual(answers.sent));
    await enter.settle();
    expect(
      dispatchedCommands().filter((command) => command.type === "runtime-request.respond"),
    ).toMatchObject([
      { threadId: waiting.id, requestId: enter.questionTarget(waiting, "q-7").requestId },
    ]);
    expect(detect).toHaveBeenCalledTimes(checking ? 1 : 0);
    await app.armed();
  },
);

it.each([true, false])(
  "the dock explains why a mouse-focused option can't attach (capture: %s)",
  async (capturing) => {
    const waiting = newThread(makeQuestion(7, { multiSelect: true, allowCustomAnswer: capturing }));
    await using app = await openRecording([newThread(single(1)), waiting]);
    await enter.showQuestionDock(app, waiting);
    await pick(["Option 7A"]);
    const target = enter.questionTarget(waiting, "q-7");
    if (capturing) {
      await pressEnter();
      await app.armed(target);
      await advance("bound");
    }
    const notice = capturing
      ? alreadyRecording
      : /^No message was sent\. The recording is still available/;
    await enter.expectEnter(app, capturing ? [target] : [], { notice });
    const card = enter.option("7A").element().closest('[data-slot="attention-input-body"]');
    expect(card?.querySelector('[data-slot="superwhisper-enter-cue"]')?.textContent).toContain(
      "Superwhisper recording not attached",
    );
  },
);

it("typing, sending and the keyboard's own presses run no check and show nothing", async () => {
  const detect = enter.recording();
  await using app = await openRecording([newThread(single(1), single(2), single(3))], detect);
  await userEvent.fill(enter.answerField(), "Blue.");
  await keys("{Shift>}{Enter}{/Shift}");
  await expect.element(enter.answerField()).toHaveValue("Blue.\n");
  await pressEnter();
  await visible(text("2/3"));
  // One pick after another, with the app moving focus on.
  await keys("{Shift>}{Tab}{/Shift}{Shift>}{Tab}{/Shift}");
  await expect.element(enter.option("2A")).toHaveFocus();
  await pressEnter();
  await expect.element(enter.option("3A")).toHaveFocus();
  await pressEnter();
  await vi.waitFor(() => expect(sent()).toEqual(answers.sent));
  await userEvent.fill(enter.composer(), "Ship it");
  await pressEnter();
  await vi.waitFor(() => expect(sent()).toEqual([...answers.sent, "message.dispatch"]));
  expect(detect).not.toHaveBeenCalled();
  expect(enter.state().notices).toBe(0);
  await app.armed();
});

it("modified, repeated and composing Enter and other owners of Enter are left alone", async () => {
  const detect = enter.recording();
  await using app = await openRecording([newThread()], detect);
  const press = (element: Element, init: KeyboardEventInit = {}) => {
    const options = { key: "Enter", bubbles: true, cancelable: true, ...init };
    return act(() => element.dispatchEvent(new KeyboardEvent("keydown", options)));
  };
  for (const flag of ["shiftKey", "metaKey", "ctrlKey", "altKey", "repeat", "isComposing"]) {
    await press(document.body, { [flag]: true });
  }
  await app.show(<div data-testid="owner" />);
  const owner = page.getByTestId("owner").element();
  for (const markup of [
    "<button data-owner>Other</button>",
    '<a data-owner href="#other">Other</a>',
    "<input data-owner>",
    '<div data-terminal-owner="drawer"><div data-owner tabindex="0"></div></div>',
    '<div role="menu"><div data-owner role="menuitemradio" tabindex="0"></div></div>',
    '<div role="dialog"><button data-owner>Confirm</button></div>',
  ]) {
    owner.innerHTML = markup;
    // Tab moved focus last, so it stays the keyboard's when the app moves it on.
    await keys("{Tab}");
    const element = owner.querySelector<HTMLElement>("[data-owner]")!;
    await act(() => element.focus());
    await press(element);
  }
  expect(detect).not.toHaveBeenCalled();
});
