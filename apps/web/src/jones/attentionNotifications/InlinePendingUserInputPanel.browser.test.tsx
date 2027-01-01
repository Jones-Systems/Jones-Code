import { answerDraftKey } from "@t3tools/client-runtime/jones/attention-notifications";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render, stubGlobal } from "../../../test/render";
import type { PendingUserInput } from "../../session-logic";
import { getAnswerDraftStore, getAttentionFocusScope } from "./attentionStores";
import { AttentionPanelWindow } from "./AttentionPanelWindow";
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

it("transfers editing from the inline question to the pop-out and back", async () => {
  using _drafts = freshDrafts();
  await using screen = await render(panel());
  await expect.element(screen.getByText("How should this ship?")).toBeVisible();
  expect(getAnswerDraftStore().get(key)?.lease).toBe("inline");

  const button = screen.getByRole("button", { name: "Pop out" });
  await expect.element(button).toBeVisible();
  expect(button.element().textContent?.trim()).toBe("");
  expect(button.element().querySelector("svg")).not.toBeNull();

  await button.click();
  expect(getAnswerDraftStore().get(key)?.lease).toBe("popout");
  const banner = screen.container.querySelector('[data-slot="attention-popped-out-banner"]')!;
  expect(banner.textContent).toContain("Answering in pop-out");
  expect(banner.textContent).toContain("Dock back");
  expect(screen.container.textContent).not.toContain("How should this ship?");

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

it.each(["legacy", "denied", "blocked", "failed reveal", "closed", "pagehide"])(
  "keeps the request editable after a %s pop-out",
  async (outcome) => {
    using _drafts = freshDrafts();
    const store = getAnswerDraftStore();
    store.setAnswer(key, "question", { customAnswer: "Keep this text" });
    store.claimLease(key, "popout");
    const frame = document.createElement("iframe");
    document.body.appendChild(frame);
    const child = frame.contentWindow!;
    let closed: ((name: string) => void) | undefined;
    let name = "";
    const allow = vi.fn(async (id: string) => {
      name = id;
      if (outcome === "denied") throw new Error("denied");
    });
    const reveal = vi.fn(async () => {
      if (outcome === "failed reveal") throw new Error("lost child");
    });
    const oldOpen = vi.fn();
    using _old = stubGlobal("jonesAttentionPanel", { openAttentionPanel: oldOpen });
    using _bridge = stubGlobal(
      "jonesAttentionPopout",
      outcome === "legacy"
        ? undefined
        : {
            onClosed: (callback: (name: string) => void) => {
              closed = callback;
              return () => {
                closed = undefined;
              };
            },
          },
    );
    using _desktop = stubGlobal("desktopBridge", {
      allowThreadPopout: allow,
      revealThreadPopout: reveal,
    });
    using open = vi.spyOn(window, "open").mockReturnValue(outcome === "blocked" ? null : child);
    try {
      await using screen = await render(
        <AttentionPanelWindow active>{(layout) => <button>{layout}</button>}</AttentionPanelWindow>,
      );
      if (outcome === "closed" || outcome === "pagehide") {
        await vi.waitFor(() => expect(child.document.body.textContent).toContain("fill"));
        expect(getAttentionFocusScope(child)).not.toBe(getAttentionFocusScope());
        closed?.("stale");
        expect(store.get(key)?.lease).toBe("popout");
        if (outcome === "closed") closed?.(name);
        else child.dispatchEvent(new Event("pagehide"));
        await vi.waitFor(() => expect(store.get(key)?.lease).toBe("dock"));
      } else {
        if (outcome === "legacy") expect(allow).not.toHaveBeenCalled();
        else await vi.waitFor(() => expect(closed).toBeUndefined());
        if (outcome === "failed reveal") expect(reveal).toHaveBeenCalledOnce();
        if (outcome === "blocked") expect(open).toHaveBeenCalledOnce();
        expect(store.get(key)?.lease).toBe("popout");
      }
      await expect.element(screen.getByText("floating-top")).toBeVisible();
      expect(store.get(key)?.answers.question?.customAnswer).toBe("Keep this text");
      expect(oldOpen).not.toHaveBeenCalled();
    } finally {
      frame.remove();
    }
  },
);
