import { answerDraftKey } from "@t3tools/client-runtime/jones/attention-notifications";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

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

function panel(props: { onToggleOption?: () => boolean } = {}) {
  return (
    <InlinePendingUserInputPanel
      pendingUserInputs={[prompt]}
      cwd={undefined}
      threadRef={threadRef}
      respondingRequestIds={[]}
      answers={{}}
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

it("claims editing for the thread's own panel", async () => {
  using _drafts = freshDrafts();
  await using screen = await render(panel());
  await expect.element(screen.getByText("How should this ship?")).toBeVisible();
  expect(getAnswerDraftStore().get(key)?.lease).toBe("inline");
});

it("offers a compact icon-only Pop out control in the card header", async () => {
  using _drafts = freshDrafts();
  await using screen = await render(panel());
  const button = screen.getByRole("button", { name: "Pop out" });
  await expect.element(button).toBeVisible();
  expect(button.element().textContent?.trim()).toBe("");
  expect(button.element().querySelector("svg")).not.toBeNull();
});

it("pops out: transfers the lease and says where the question is being answered", async () => {
  using _drafts = freshDrafts();
  await using screen = await render(panel());
  await screen.getByRole("button", { name: "Pop out" }).click();

  expect(getAnswerDraftStore().get(key)?.lease).toBe("popout");
  const banner = screen.container.querySelector('[data-slot="attention-popped-out-banner"]')!;
  expect(banner.textContent).toContain("Answering in pop-out");
  expect(banner.textContent).toContain("Dock back");
  expect(screen.container.textContent).not.toContain("How should this ship?");
});

it("docks back: the question returns and the inline panel takes the lease again", async () => {
  using _drafts = freshDrafts();
  await using screen = await render(panel());
  await screen.getByRole("button", { name: "Pop out" }).click();
  await screen.getByRole("button", { name: "Dock back" }).click();

  await expect.element(screen.getByText("How should this ship?")).toBeVisible();
  await expect.poll(() => getAnswerDraftStore().get(key)?.lease).toBe("inline");
  expect(screen.container.querySelector('[data-slot="attention-popped-out-banner"]')).toBeNull();
});

it("stays popped out when the thread behind it is focused", async () => {
  using _drafts = freshDrafts();
  await using screen = await render(panel());
  await screen.getByRole("button", { name: "Pop out" }).click();
  // Another claim by the same panel, as on remount, does not take the question back.
  getAnswerDraftStore().claimLease(key, "inline");
  expect(getAnswerDraftStore().get(key)?.lease).toBe("popout");
  await expect.element(screen.getByText("Answering in pop-out")).toBeVisible();
});

it("shows the popped-out banner when another window pops the request out", async () => {
  using _drafts = freshDrafts();
  await using screen = await render(panel());
  await expect.element(screen.getByText("How should this ship?")).toBeVisible();
  getAnswerDraftStore().claimLease(key, "popout", { force: true });
  await expect.element(screen.getByText("Answering in pop-out")).toBeVisible();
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
