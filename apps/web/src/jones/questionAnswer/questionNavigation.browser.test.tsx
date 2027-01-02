/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/components/ChatView";
import "~/index.css";
import { threadWithHistory, type FakeDriver } from "../../../test/fakeEnvironment";
import { makeQuestion, openThreads, path, threadWithQuestions } from "./questionAppFixtures";
import "../superwhisper/composerCursor.cases";
import "../superwhisper/enterAttach.cases";
import "../superwhisper/enterCue.cases";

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

vi.mock(import("~/components/Sidebar"), async (orig) => {
  const mod = await orig();
  const Orig = mod.default;
  return {
    ...mod,
    default: (props: Parameters<typeof Orig>[0]) =>
      (globalThis as Record<PropertyKey, unknown>)[Symbol.for("jones.test.questionAppSidebar")] ===
      false ? (
        <></>
      ) : (
        <Orig {...props} />
      ),
  };
});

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

const fiveQuestions = () => [1, 2, 3, 4, 5].map((n) => makeQuestion(n));

// Batch consecutive shortcuts, releasing both keys each time. The card ignores key auto-repeat.
const pressPrevious = (count = 1) => userEvent.keyboard("{Meta>}{ArrowLeft}{/Meta}".repeat(count));
const pressNext = (count = 1) => userEvent.keyboard("{Meta>}{ArrowRight}{/Meta}".repeat(count));

it("switches threads from the composer but clamps traversal at both ends of a focused question list", async () => {
  const threadA = threadWithQuestions("thread-a-bounds", fiveQuestions());
  const threadB = threadWithHistory("thread-b-other", 1);
  await using app = await openThreads([threadA, threadB]);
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
  await using app = await openThreads([threadA, threadB]);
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
  await using app = await openThreads([threadSingle, threadOther]);
  const { router } = app;

  await expect.element(page.getByText("Question prompt 1?")).toBeVisible();
  await userEvent.click(page.getByLabelText("Your answer"));
  await pressNext();
  await vi.waitFor(() => expect(router.history.location.pathname).toBe(path(threadOther.id)));
});
