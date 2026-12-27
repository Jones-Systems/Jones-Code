import { answerDraftKey } from "@t3tools/client-runtime/jones/attention-notifications";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import type { PendingUserInput } from "../../session-logic";
import { getAnswerDraftStore, getAttentionFocusScope } from "./attentionStores";
import { InlinePendingUserInputPanel } from "./InlinePendingUserInputPanel";

const environmentId = EnvironmentId.make("env-inline");
const threadId = ThreadId.make("thread-inline");
const threadRef = { environmentId, threadId };

const prompt: PendingUserInput = {
  requestId: RuntimeRequestId.make("request-inline"),
  createdAt: "2026-12-01T00:00:00.000Z",
  dismissible: false,
  responseCapability: "live",
  questions: [
    {
      id: "question",
      header: "Rollout",
      question: "How should this ship?",
      options: [{ label: "Incremental", description: "One module at a time" }],
      multiSelect: false,
    },
  ],
};
const key = answerDraftKey(environmentId, threadId, prompt.requestId);

function panel(props: { onToggleOption?: () => boolean; selected?: boolean } = {}) {
  return (
    <InlinePendingUserInputPanel
      pendingUserInputs={[prompt]}
      cwd={undefined}
      threadRef={threadRef}
      respondingRequestIds={[]}
      answers={props.selected ? { question: { selectedOptionValues: ["Incremental"] } } : {}}
      questionIndex={0}
      onToggleOption={props.onToggleOption ?? vi.fn(() => true)}
      onAdvance={vi.fn()}
      onDismiss={vi.fn()}
    />
  );
}

/** The window's draft store is shared, so each test removes its request's draft when it ends. */
function freshDrafts(): Disposable {
  return { [Symbol.dispose]: () => getAnswerDraftStore().remove(key) };
}

it("moves one editable question to the side sheet and back with its draft intact", async () => {
  using _drafts = freshDrafts();
  getAnswerDraftStore().setAnswer(key, "question", { customAnswer: "Staged rollout" });
  const onToggleOption = vi.fn(() => true);
  await using screen = await render(panel({ onToggleOption }));
  await screen.getByRole("button", { name: "Open in side panel" }).click();
  expect(document.querySelectorAll('[data-slot="inline-pending-user-input"]')).toHaveLength(1);
  expect(screen.container.querySelector('[data-slot="inline-pending-user-input"]')).toBeNull();
  await page.getByText("Incremental").click();
  expect(onToggleOption).toHaveBeenCalledOnce();
  await screen.rerender(panel({ onToggleOption, selected: true }));
  const selected = () => document.querySelector("[aria-pressed=true]")?.textContent;
  expect(selected()).toContain("Incremental");
  await page.getByRole("button", { name: "Close side panel" }).click();
  await expect.element(screen.getByText("How should this ship?")).toBeVisible();
  expect(selected()).toContain("Incremental");
  expect(getAnswerDraftStore().get(key)?.answers.question?.customAnswer).toBe("Staged rollout");
});

it("keeps a question reachable on remount and when a legacy window broadcasts a pop-out lease", async () => {
  using _drafts = freshDrafts();
  getAnswerDraftStore().claimLease(key, "popout");
  await using screen = await render(panel());
  await expect.element(screen.getByText("How should this ship?")).toBeVisible();
  getAnswerDraftStore().claimLease(key, "popout");
  await screen.rerender(panel());
  await expect.element(screen.getByText("How should this ship?")).toBeVisible();
});

it("takes the digit shortcuts while it is the panel being used", async () => {
  const onToggleOption = vi.fn(() => true);
  using _drafts = freshDrafts();
  await using screen = await render(panel({ onToggleOption }));
  await expect.element(screen.getByText("Incremental")).toBeVisible();
  await userEvent.keyboard("1");
  expect(onToggleOption).toHaveBeenCalledOnce();
});

it("leaves the digit shortcuts to another panel once the user is working in it", async () => {
  const onToggleOption = vi.fn(() => true);
  using _drafts = freshDrafts();
  await using screen = await render(panel({ onToggleOption }));
  await expect.element(screen.getByText("Incremental")).toBeVisible();

  const scope = getAttentionFocusScope();
  const unregister = scope.register("dock-panel", "dock");
  try {
    scope.activate("dock-panel");
    await userEvent.keyboard("1");
    expect(onToggleOption).not.toHaveBeenCalled();
  } finally {
    unregister();
  }
});
