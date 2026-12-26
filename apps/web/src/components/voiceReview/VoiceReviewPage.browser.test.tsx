/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { VoiceReviewDraft } from "@t3tools/contracts/voiceReview";
import { voiceReviewRecentFixture } from "@t3tools/client-runtime/voice-review/fixtures";
import type { PersonalEnvironmentState } from "@t3tools/client-runtime/jones/workstreams/personal";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { act, fakeTimers, render } from "../../../test/render";
import {
  EnvironmentVoiceReview,
  RELEASED_WAIT_MS,
  RELEASED_WAITING_LABEL,
  VoiceDispatcherDeliveries,
} from "./VoiceReviewPage";
import { RoutingDiagnostics } from "./RoutingDiagnostics";
import { ReviewTimeContext, ReviewTimeStore } from "../../jones/workQueue/reviewTime";
import type { VoiceReviewTransport } from "./voiceReviewActions";

const voice = vi.hoisted(() => ({
  list: vi.fn(),
  mutate: vi.fn<VoiceReviewTransport["mutate"]>(),
  get: vi.fn<VoiceReviewTransport["get"]>(),
  sendOptions: vi.fn<VoiceReviewTransport["sendOptions"]>(),
  sendReviewed: vi.fn<VoiceReviewTransport["sendReviewed"]>(),
  environments: [] as readonly PersonalEnvironmentState[],
}));

vi.mock("./useVoiceReview", () => ({
  useVoiceReview: () => ({
    fetchList: voice.list,
    transport: voice,
    review: { diagnostics: vi.fn() },
  }),
}));

vi.mock("../../state/workstreamsPersonal", () => ({
  usePersonalWorkstreams: () => ({ state: { environments: voice.environments } }),
}));

const draft: VoiceReviewDraft = {
  ...voiceReviewRecentFixture.entries[1]!.draft,
  state: "held",
  remaining_ms: 180_000,
  routing_target: "Review fixture",
};
const second = { ...draft, id: "second-prompt", routing_target: "Other fixture" } as const;
const environmentId = EnvironmentId.make("fixture");

it("opens the exact Dispatcher thread and discloses accepted and failed delivery evidence", async () => {
  await using screen = await render(
    <VoiceDispatcherDeliveries
      receipts={[
        {
          environmentId: "linked-host",
          threadId: "dispatcher:fixture",
          commandId: "native-command",
          messageId: "native-message",
          acceptedSequence: 42,
        },
        { failureCategory: "dispatch_outcome_unknown" },
      ]}
    />,
    { router: false },
  );
  void screen;
  await expect
    .element(page.getByRole("link", { name: "Open Dispatcher thread" }))
    .toHaveAttribute("href", "/linked-host/dispatcher%3Afixture");
  await page.getByText("Delivery receipt", { exact: true }).first().click();
  await expect.element(page.getByText("native-message", { exact: true })).toBeVisible();
  await expect.element(page.getByText("42", { exact: true })).toBeVisible();
  await expect
    .element(page.getByText("Check the Dispatcher thread for your message before sending again."))
    .toBeVisible();
});
const options = {
  schema: "voice.reviewed-send/v1",
  workstream_ids: ["local", "remote", "closed"],
  can_send_without_workstream: true,
} as const;

function workstream(id: string, name: string, lifecycle: "active" | "completed" = "active") {
  return {
    id,
    name,
    lifecycle,
    color: null,
    orderKey: "b",
    createdAt: "2026-10-02T12:00:00.000Z",
    updatedAt: "2026-10-02T12:00:00.000Z",
  };
}

function pending(id = draft.id, unavailable = false, onDirtyChange?: (dirty: boolean) => void) {
  return (
    <EnvironmentVoiceReview
      environmentId={environmentId}
      linkedKey={`voice:${id}`}
      unavailable={unavailable}
      {...(onDirtyChange ? { onDirtyChange } : {})}
    />
  );
}

function setupVoiceFixture(): Disposable {
  voice.list.mockResolvedValue({ drafts: [draft, second] });
  voice.sendOptions.mockResolvedValue(null);
  return {
    [Symbol.dispose]() {
      voice.list.mockReset();
      voice.mutate.mockReset();
      voice.get.mockReset();
      voice.sendOptions.mockReset();
      voice.sendReviewed.mockReset();
      voice.environments = [];
    },
  };
}

function input(textarea: HTMLTextAreaElement, text: string) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
    textarea,
    text,
  );
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("Pending inline composition", () => {
  it("shows both fields, keeps the countdown on focus, and retains fields through a capped refresh and selection", async () => {
    using _fixture = setupVoiceFixture();
    const { id, revision } = draft;
    const editing = { ...draft, revision: revision + 1, state: "editing" } as const;
    const text = "Updated prompt\n\nAdditional instructions:\nInclude examples.";
    voice.mutate
      .mockResolvedValueOnce({ draft: editing, edit_handle: "fixture-lease" })
      .mockResolvedValueOnce({
        draft: { ...editing, revision: revision + 2, state: "paused", text },
        edit_handle: null,
      })
      .mockResolvedValueOnce({
        draft: {
          ...editing,
          revision: revision + 3,
          state: "released",
          text: null,
          command_id: "fixture-command",
        },
        edit_handle: null,
      });
    const onDirtyChange = vi.fn();
    using _timers = fakeTimers();
    const show = (selection: string) => (
      <EnvironmentVoiceReview
        environmentId={EnvironmentId.make("fixture")}
        linkedKey={`voice:${selection}`}
        onDirtyChange={onDirtyChange}
      />
    );
    await using screen = await render(show(id), { router: false });
    const promptField = () => screen.container.querySelectorAll("textarea")[0]!;
    const instructionsField = () => screen.container.querySelectorAll("textarea")[1]!;
    expect(promptField().value).toBe(draft.text);
    expect(instructionsField().value).toBe("");
    expect(voice.mutate).not.toHaveBeenCalled();
    await act(() => promptField().focus());
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    // Without a review-time read, release behavior is unknown: no promise either way.
    expect(screen.container.textContent).toContain("2:59 left");
    expect(screen.container.textContent).not.toContain("Releasing in");
    expect(voice.mutate).not.toHaveBeenCalled();

    const originalField = promptField();
    await act(() => input(originalField, "Updated prompt"));
    expect(document.activeElement).toBe(originalField);
    expect(promptField()).toBe(originalField);
    await act(() => input(instructionsField(), "Include examples."));
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(voice.mutate).toHaveBeenCalledExactlyOnceWith(id, "edit-begin", {
      expected_revision: revision,
    });

    const capped = Array.from({ length: 49 }, (_, i) => ({ ...second, id: `fixture-${i}` }));
    voice.list.mockResolvedValue({ drafts: [second, ...capped] });
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(screen.container.textContent).toContain("Outside the latest Pending sample");
    expect(promptField().value).toBe("Updated prompt");
    expect(instructionsField().value).toBe("Include examples.");

    await act(() => screen.rerender(show(second.id)));
    expect(promptField().value).toBe(second.text);
    expect(instructionsField().value).toBe("");
    voice.list.mockResolvedValue({ drafts: [editing, second] });
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    await act(() => screen.rerender(show(id)));
    expect(promptField().value).toBe("Updated prompt");
    expect(instructionsField().value).toBe("Include examples.");
    const send = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Send now to Review fixture"]',
    )!;
    await act(() => send.click());
    expect(voice.mutate.mock.calls.slice(1)).toEqual([
      [id, "edit-save", { expected_revision: revision + 1, text, edit_handle: "fixture-lease" }],
      [id, "send-now", { expected_revision: revision + 2 }],
    ]);
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it("announces the selected Workstream and sends to its reviewed route", async () => {
    using _fixture = setupVoiceFixture();
    voice.environments = [
      {
        environmentId,
        status: "ready",
        confirmed: true,
        workstreamCount: 1,
        workstreams: [workstream("local", "Design")],
      },
    ];
    voice.sendOptions.mockResolvedValue(options);
    const editing = { ...draft, state: "editing", revision: draft.revision + 1 } as const;
    voice.mutate.mockResolvedValueOnce({ draft: editing, edit_handle: "fixture-lease" });
    voice.sendReviewed.mockResolvedValue({
      draft: {
        ...draft,
        state: "released",
        revision: editing.revision + 1,
        command_id: "fixture-command",
      },
      edit_handle: null,
    });
    await using screen = await render(pending(), { router: false });
    await screen.getByRole("combobox", { name: "Workstream (optional)" }).click();
    await page.getByRole("option", { name: "Design", exact: true }).click();
    const send = screen.getByRole("button", { name: "Send now to Design", exact: true });
    await expect.element(send).toHaveTextContent("Send now");
    await send.click();
    expect(voice.sendReviewed).toHaveBeenCalledExactlyOnceWith(draft.id, {
      workstream_id: "local",
      expected_revision: editing.revision,
      edit_handle: "fixture-lease",
    });
  });

  it("offers only open broker-approved Workstreams from this environment and retains a stale choice", async () => {
    using _fixture = setupVoiceFixture();
    const local = workstream("local", "Design");
    const source = {
      environmentId,
      status: "ready",
      confirmed: true,
      workstreamCount: 3,
      workstreams: [
        local,
        workstream("closed", "Completed", "completed"),
        workstream("other", "Unapproved"),
      ],
    } as const;
    const foreign = {
      ...source,
      environmentId: EnvironmentId.make("another-environment"),
      workstreamCount: 2,
      workstreams: [workstream("local", "Foreign name"), workstream("remote", "Foreign inbox")],
    };
    voice.environments = [source, foreign];
    voice.sendOptions.mockResolvedValue(options);
    const editing = { ...draft, state: "editing", revision: draft.revision + 1 } as const;
    voice.mutate.mockResolvedValueOnce({ draft: editing, edit_handle: "fixture-lease" });
    voice.sendReviewed.mockResolvedValue({
      draft: {
        ...draft,
        state: "released",
        revision: editing.revision + 1,
        command_id: "fixture-command",
      },
      edit_handle: null,
    });
    const dirty = vi.fn();
    await using screen = await render(pending(draft.id, false, dirty), { router: false });
    const picker = screen.getByRole("combobox", { name: "Workstream (optional)" });
    const send = screen.getByRole("button", { name: "Send now", exact: true });
    await expect.element(picker).toHaveTextContent("No Workstream");
    await expect.element(send).toBeVisible();
    await picker.click();
    await expect.element(page.getByRole("option", { name: "No Workstream" })).toBeVisible();
    await expect.element(page.getByRole("option", { name: "Design", exact: true })).toBeVisible();
    for (const name of ["Foreign name", "Foreign inbox", "Unapproved", "Completed"]) {
      await expect.element(page.getByRole("option", { name, exact: true })).not.toBeInTheDocument();
    }
    expect(voice.mutate).not.toHaveBeenCalled();
    await page.getByRole("option", { name: "Design", exact: true }).click();
    await expect.element(picker).toHaveTextContent("Design");
    expect(dirty).toHaveBeenLastCalledWith(true);
    expect(voice.mutate).toHaveBeenCalledExactlyOnceWith(draft.id, "edit-begin", {
      expected_revision: draft.revision,
    });

    await screen.rerender(pending(second.id, false, dirty));
    await expect.element(picker).toHaveTextContent("No Workstream");
    await screen.rerender(pending(draft.id, true, dirty));
    voice.environments = [{ ...source, confirmed: false }, foreign];
    await screen.rerender(pending(draft.id, false, dirty));
    await expect.element(picker).toHaveTextContent("Selected Workstream unavailable");
    await expect.element(send).toHaveAttribute("aria-disabled", "true");
    await act(() => (send.element() as HTMLButtonElement).click());
    expect(voice.sendReviewed).not.toHaveBeenCalled();

    voice.sendOptions.mockResolvedValueOnce(null);
    const retry = screen.getByRole("button", { name: "Check send options again" });
    await retry.click();
    await expect.element(send).toHaveAttribute("aria-disabled", "true");
    await act(() => (send.element() as HTMLButtonElement).click());
    expect(voice.sendReviewed).not.toHaveBeenCalled();
    expect(voice.mutate).toHaveBeenCalledExactlyOnceWith(draft.id, "edit-begin", {
      expected_revision: draft.revision,
    });

    await retry.click();
    await picker.click();
    await page.getByRole("option", { name: "No Workstream" }).click();
    await expect.element(picker).toHaveTextContent("No Workstream");
    await send.click();
    expect(voice.sendReviewed).toHaveBeenCalledExactlyOnceWith(draft.id, {
      workstream_id: null,
      expected_revision: editing.revision,
      edit_handle: "fixture-lease",
    });
  });

  it("holds Send now while checking or on failure and gives an actionable route issue for zero options", async () => {
    using _fixture = setupVoiceFixture();
    let resolveCheck!: (value: Awaited<ReturnType<VoiceReviewTransport["sendOptions"]>>) => void;
    const check = new Promise<Awaited<ReturnType<VoiceReviewTransport["sendOptions"]>>>(
      (resolve) => {
        resolveCheck = resolve;
      },
    );
    voice.sendOptions
      .mockReturnValueOnce(check)
      .mockRejectedValueOnce(new Error("Probe failed"))
      .mockResolvedValueOnce(null);
    await using screen = await render(pending(), { router: false });
    const send = screen.getByRole("button", { name: "Send now", exact: true });
    const retry = screen.getByRole("button", { name: "Check send options again" });
    await expect.element(send).toHaveAttribute("aria-disabled", "true");
    await expect.element(screen.getByText("Checking where this prompt can be sent…")).toBeVisible();
    await act(() =>
      resolveCheck({ ...options, workstream_ids: [], can_send_without_workstream: false }),
    );
    await expect.element(send).toHaveAttribute("aria-disabled", "true");
    await expect.element(screen.getByText(/No receiving thread is available/)).toBeVisible();
    await retry.click();
    await expect.element(send).toHaveAttribute("aria-disabled", "true");
    await expect
      .element(screen.getByText("Could not check this prompt’s destinations."))
      .toBeVisible();
    expect(voice.mutate).not.toHaveBeenCalled();
    expect(voice.sendReviewed).not.toHaveBeenCalled();
    await retry.click();
    await expect
      .element(screen.getByRole("button", { name: "Send now to Review fixture" }))
      .not.toHaveAttribute("aria-disabled");
  });

  it("identifies a known earlier-prompt hold without describing it as a missing inbox", async () => {
    using _fixture = setupVoiceFixture();
    voice.list.mockResolvedValue({
      drafts: [
        { ...draft, routing_state: "awaiting_dependency", dependencies: [second.id] },
        second,
      ],
    });
    voice.sendOptions.mockResolvedValue({
      ...options,
      workstream_ids: [],
      can_send_without_workstream: false,
    });
    await using screen = await render(pending(), { router: false });
    await expect
      .element(
        screen.getByText(
          "Waiting for an earlier prompt. Check send options again after it clears.",
        ),
      )
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Send now", exact: true }))
      .toHaveAttribute("aria-disabled", "true");
    expect(voice.mutate).not.toHaveBeenCalled();
    expect(voice.sendReviewed).not.toHaveBeenCalled();
  });

  it("reconciles a lost reviewed send for the retained draft after a capped poll and row switch", async () => {
    using _fixture = setupVoiceFixture();
    using _timers = fakeTimers();
    voice.list.mockResolvedValue({
      drafts: [
        { ...draft, state: "blocked", routing_state: "owner_required", reason: "owner_required" },
        second,
      ],
    });
    voice.sendOptions.mockResolvedValue(options);
    const editing = { ...draft, revision: draft.revision + 1, state: "editing" } as const;
    voice.mutate.mockResolvedValueOnce({ draft: editing, edit_handle: "fixture-lease" });
    voice.sendReviewed.mockRejectedValue(new Error("Lost reviewed send acknowledgement"));
    voice.get.mockResolvedValue(editing);
    await using screen = await render(pending(), { router: false });
    const send = screen.getByRole("button", { name: "Send now", exact: true });
    const textarea = screen.getByRole("textbox", { name: "Prompt text to Review fixture" });
    expect(screen.container.textContent).toContain("It can't send until it has a destination.");
    expect(send.element().hasAttribute("aria-disabled")).toBe(false);
    await act(() => input(textarea.element() as HTMLTextAreaElement, "Local follow-up"));
    await act(() => (send.element() as HTMLButtonElement).click());
    expect(voice.sendReviewed).toHaveBeenCalledExactlyOnceWith(draft.id, {
      expected_revision: editing.revision,
      workstream_id: null,
      text: "Local follow-up",
      edit_handle: "fixture-lease",
    });
    expect(voice.get).toHaveBeenCalledExactlyOnceWith(draft.id);

    const capped = Array.from({ length: 49 }, (_, i) => ({ ...second, id: `capped-${i}` }));
    voice.list.mockResolvedValue({ drafts: [second, ...capped] });
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    // Leaving the list runs the one automatic recheck; the same revision keeps it unconfirmed.
    expect(voice.get).toHaveBeenCalledTimes(2);
    await screen.rerender(pending(second.id));
    await screen.rerender(pending());
    expect((textarea.element() as HTMLTextAreaElement).value).toBe("Local follow-up");
    expect(send.element().getAttribute("aria-disabled")).toBe("true");
    expect(screen.container.textContent).toContain("Outside the latest Pending sample");
    await act(() => (send.element() as HTMLButtonElement).click());
    expect(voice.sendReviewed).toHaveBeenCalledTimes(1);

    voice.get.mockResolvedValue({
      ...editing,
      revision: editing.revision + 1,
      state: "released",
      command_id: "fixture-command",
    });
    const check = screen.getByRole("button", { name: "Check current state" });
    await act(() => (check.element() as HTMLButtonElement).click());
    expect(voice.get.mock.calls).toEqual([[draft.id], [draft.id], [draft.id]]);
    expect(voice.sendReviewed).toHaveBeenCalledTimes(1);
    expect(voice.mutate).toHaveBeenCalledTimes(1);
    expect(screen.container.textContent).toContain("This prompt has ended");
  });

  it("does not report another session's edit after this session's reviewed send is rejected", async () => {
    using _fixture = setupVoiceFixture();
    voice.sendOptions.mockResolvedValue(options);
    const editing = { ...draft, revision: draft.revision + 1, state: "editing" } as const;
    voice.mutate.mockResolvedValueOnce({ draft: editing, edit_handle: "fixture-lease" });
    voice.sendReviewed.mockRejectedValue({ _tag: "VoiceReviewConflictError" });
    voice.get.mockResolvedValue(editing);
    await using screen = await render(pending(), { router: false });
    const textarea = screen.getByRole("textbox", { name: "Prompt text to Review fixture" });
    await act(() => input(textarea.element() as HTMLTextAreaElement, "Local follow-up"));
    const send = screen.getByRole("button", { name: "Send now", exact: true });
    await act(() => (send.element() as HTMLButtonElement).click());
    expect(voice.sendReviewed).toHaveBeenCalledOnce();
    await expect.element(screen.getByText(/The prompt or its destination changed/)).toBeVisible();
    const check = screen.getByRole("button", { name: "Check current state" });
    await act(() => (check.element() as HTMLButtonElement).click());
    expect(voice.get).toHaveBeenLastCalledWith(draft.id);
    expect(screen.container.textContent).not.toContain("Check the current state before acting");
    expect(screen.container.textContent).not.toContain("Another session holds the edit");
    expect((textarea.element() as HTMLTextAreaElement).value).toBe("Local follow-up");
  });

  it("groups a paused prompt under Paused before the next list read", async () => {
    using _fixture = setupVoiceFixture();
    voice.mutate.mockResolvedValueOnce({
      draft: { ...draft, revision: draft.revision + 1, state: "paused" },
      edit_handle: null,
    });
    await using screen = await render(pending(), { router: false });
    const group = (label: string) =>
      screen.container.querySelector(`ul[aria-label="Pending prompts: ${label}"]`)?.textContent ??
      "";
    expect(group("In review")).toContain("Review fixture");
    voice.list.mockReturnValue(new Promise(() => undefined));
    const pause = screen.getByRole("button", { name: "Pause prompt to Review fixture" });
    await act(() => (pause.element() as HTMLButtonElement).click());
    expect(voice.mutate).toHaveBeenCalledExactlyOnceWith(draft.id, "pause", {
      expected_revision: draft.revision,
    });
    // The narrow layout focuses the expanded row, which pins list order while focus stays there.
    await act(() => (document.activeElement as HTMLElement | null)?.blur());
    await vi.waitFor(() => expect(group("Paused")).toContain("Review fixture"));
    expect(group("In review")).not.toContain("Review fixture");
    expect(group("In review")).toContain("Other fixture");
  });

  it("reports a failed list read as a stale list, not an uncertain action", async () => {
    using _fixture = setupVoiceFixture();
    using _timers = fakeTimers();
    await using screen = await render(pending(), { router: false });
    expect(screen.container.textContent).toContain("Review fixture");
    voice.list.mockRejectedValue(new Error("Pending read failed"));
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(screen.container.textContent).toContain(
      "Pending prompts could not be refreshed. Showing the last read.",
    );
    expect(screen.container.textContent).not.toContain("The result is uncertain");
    expect(screen.container.textContent).toContain("Review fixture");
  });

  it("shows the newest revision of the list and controller drafts", async () => {
    using _fixture = setupVoiceFixture();
    const paused = { ...draft, revision: draft.revision + 1, state: "paused" } as const;
    voice.mutate.mockResolvedValueOnce({ draft: paused, edit_handle: null });
    using _timers = fakeTimers();
    await using screen = await render(pending(), { router: false });
    const group = (label: string) =>
      screen.container.querySelector(`ul[aria-label="Pending prompts: ${label}"]`)?.textContent ??
      "";
    // This list read started before the pause, so it still reports the older revision.
    let resolveList!: (value: { drafts: VoiceReviewDraft[] }) => void;
    voice.list.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveList = resolve;
      }),
    );
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    const pause = screen.getByRole("button", { name: "Pause prompt to Review fixture" });
    await act(() => (pause.element() as HTMLButtonElement).click());
    await act(() => (document.activeElement as HTMLElement | null)?.blur());
    expect(group("Paused")).toContain("Review fixture");
    await act(() => resolveList({ drafts: [draft, second] }));
    expect(group("Paused")).toContain("Review fixture");
    expect(group("In review")).not.toContain("Review fixture");
    // A newer list sample wins over the controller's older observation.
    voice.list.mockResolvedValue({
      drafts: [{ ...draft, revision: draft.revision + 2, state: "held" }, second],
    });
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(group("In review")).toContain("Review fixture");
    expect(group("Paused")).not.toContain("Review fixture");
  });

  it("a sent prompt leaves the Pending count but stays visible until Queued shows it", async () => {
    using _fixture = setupVoiceFixture();
    const released = {
      ...draft,
      revision: draft.revision + 1,
      state: "released",
      command_id: "fixture-command",
    } as const;
    voice.mutate.mockResolvedValueOnce({ draft: released, edit_handle: null });
    const counts = vi.fn();
    const onReleased = vi.fn();
    using _timers = fakeTimers();
    const view = (recentDraftIds: ReadonlySet<string>) => (
      <EnvironmentVoiceReview
        environmentId={environmentId}
        linkedKey={`voice:${draft.id}`}
        onPendingCountChange={counts}
        onReleased={onReleased}
        recentDraftIds={recentDraftIds}
      />
    );
    await using screen = await render(view(new Set()), { router: false });
    expect(counts).toHaveBeenLastCalledWith({ count: 2, qualifier: "" });
    const row = () =>
      [...screen.container.querySelectorAll('ul[aria-label^="Pending prompts:"] li')].find((item) =>
        item.textContent?.includes("Review fixture"),
      );
    await act(() =>
      screen.container
        .querySelector<HTMLButtonElement>('button[aria-label="Send now to Review fixture"]')!
        .click(),
    );
    expect(voice.mutate).toHaveBeenCalledExactlyOnceWith(draft.id, "send-now", {
      expected_revision: draft.revision,
    });
    expect(onReleased).toHaveBeenCalledOnce();
    expect(counts).toHaveBeenLastCalledWith({ count: 1, qualifier: "" });
    expect(row()?.textContent).toContain(RELEASED_WAITING_LABEL);
    // Release is not delivery, and a direct send never enters the queue.
    expect(screen.container.textContent).toContain(
      "Released. Delivery is not confirmed yet; the next Queued read shows its progress.",
    );
    expect(screen.container.textContent).not.toContain("Released to the queue");
    expect(screen.container.textContent).not.toContain("Sent.");
    expect(screen.container.querySelector('button[aria-label^="Send now"]')).toBeNull();
    // An older list read and then one without the prompt keep it visible and uncounted.
    voice.list.mockResolvedValueOnce({ drafts: [draft, second] });
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(row()?.textContent).toContain(RELEASED_WAITING_LABEL);
    expect(counts).toHaveBeenLastCalledWith({ count: 1, qualifier: "" });
    voice.list.mockResolvedValue({ drafts: [second] });
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(row()?.textContent).toContain(RELEASED_WAITING_LABEL);
    expect(counts).toHaveBeenLastCalledWith({ count: 1, qualifier: "" });
    expect(onReleased).toHaveBeenCalledOnce();
    // The recent read now lists it, so it is under Queued and leaves Pending. Focus in the
    // list pins departing rows, so release it first.
    await act(() => (document.activeElement as HTMLElement | null)?.blur());
    await act(() => screen.rerender(view(new Set([draft.id]))));
    expect(row()).toBeUndefined();
    expect(counts).toHaveBeenLastCalledWith({ count: 1, qualifier: "" });
    // Leaving the recent read later does not bring it back.
    await act(() => screen.rerender(view(new Set())));
    expect(row()).toBeUndefined();
  });

  it("marks routing diagnostics stale after the draft revision advances", async () => {
    const diagnostics = vi.fn(async (id: string) => ({
      schema: "voice.routing-diagnostics/v1" as const,
      draft_id: id,
      source_id: draft.source_id,
      draft_revision: 2,
      routing_state: "proposed",
      jobs: [],
      unavailable: [],
    }));
    const view = (revision: number) => (
      <RoutingDiagnostics
        draftId={draft.id}
        currentRevision={revision}
        fetchDiagnostics={diagnostics}
      />
    );
    await using screen = await render(view(2), { router: false });
    await expect.element(screen.getByText("Routing: proposed · prompt revision 2")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Read at revision");
    await act(() => screen.rerender(view(3)));
    expect(screen.container.textContent).toContain(
      "Read at revision 2; the prompt is now at revision 3. Refresh diagnostics.",
    );
    // An older caller view is not newer than the reading.
    await act(() => screen.rerender(view(1)));
    expect(screen.container.textContent).not.toContain("Read at revision");
    expect(diagnostics).toHaveBeenCalledOnce();
  });

  it("prefers the revision the server read alongside the diagnostics", async () => {
    const diagnostics = vi.fn(async (id: string) => ({
      schema: "voice.routing-diagnostics/v1" as const,
      draft_id: id,
      source_id: draft.source_id,
      draft_revision: 2,
      current_draft_revision: 4,
      routing_state: "proposed",
      jobs: [],
      unavailable: [],
    }));
    await using screen = await render(
      <RoutingDiagnostics draftId={draft.id} currentRevision={2} fetchDiagnostics={diagnostics} />,
      { router: false },
    );
    await expect
      .element(
        screen.getByText(
          "Read at revision 2; the prompt is now at revision 4. Refresh diagnostics.",
        ),
      )
      .toBeVisible();
  });

  it("marks a server-current reading stale after the caller's prompt advances", async () => {
    const diagnostics = vi.fn(async (id: string) => ({
      schema: "voice.routing-diagnostics/v1" as const,
      draft_id: id,
      source_id: draft.source_id,
      draft_revision: 3,
      current_draft_revision: 3,
      routing_state: "proposed",
      jobs: [],
      unavailable: [],
    }));
    const view = (revision: number) => (
      <RoutingDiagnostics
        draftId={draft.id}
        currentRevision={revision}
        fetchDiagnostics={diagnostics}
      />
    );
    await using screen = await render(view(3), { router: false });
    await expect.element(screen.getByText("Routing: proposed · prompt revision 3")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Read at revision");
    await act(() => screen.rerender(view(4)));
    expect(screen.container.textContent).toContain(
      "Read at revision 3; the prompt is now at revision 4. Refresh diagnostics.",
    );
    expect(diagnostics).toHaveBeenCalledOnce();
  });

  it("keeps the previous diagnostics reading during a refresh and labels withheld fields", async () => {
    const reading = {
      schema: "voice.routing-diagnostics/v1" as const,
      draft_id: draft.id,
      source_id: draft.source_id,
      draft_revision: 2,
      routing_state: "proposed",
      jobs: [],
      unavailable: ["manifest", "usage_detail", "jobs", "manifest_detail", "future_token"],
    };
    let failNext!: (cause: unknown) => void;
    const diagnostics = vi
      .fn()
      .mockResolvedValueOnce(reading)
      .mockReturnValueOnce(
        new Promise((_, reject) => {
          failNext = reject;
        }),
      );
    await using screen = await render(
      <RoutingDiagnostics draftId={draft.id} currentRevision={2} fetchDiagnostics={diagnostics} />,
      { router: false },
    );
    await expect.element(screen.getByText("Routing: proposed · prompt revision 2")).toBeVisible();
    const text = () => screen.container.textContent ?? "";
    expect(text()).toContain("Context coverage is not shown for this prompt.");
    expect(text()).toContain("Some context coverage details are not shown.");
    expect(text()).toContain("Some usage details are not shown.");
    expect(text()).toContain("Some routing jobs could not be shown.");
    expect(text()).not.toContain("No routing jobs observed.");
    expect(text()).toContain("future_token");
    await screen.getByRole("button", { name: "Refresh diagnostics" }).click();
    expect(text()).toContain("Loading routing diagnostics…");
    expect(text()).toContain("Routing: proposed · prompt revision 2");
    await act(() => failNext(new Error("diagnostics read failed")));
    expect(text()).toContain(
      "Routing diagnostics could not be refreshed. Showing the previous reading.",
    );
    expect(text()).toContain("Routing: proposed · prompt revision 2");
  });

  it("drops the previous diagnostics reading when the server refuses a refresh", async () => {
    const reading = {
      schema: "voice.routing-diagnostics/v1" as const,
      draft_id: draft.id,
      source_id: draft.source_id,
      draft_revision: 2,
      routing_state: "proposed",
      jobs: [],
      unavailable: ["future_token", "future_token"],
    };
    const diagnostics = vi
      .fn()
      .mockResolvedValueOnce(reading)
      .mockRejectedValueOnce({ _tag: "VoiceReviewNotFoundError" });
    await using screen = await render(
      <RoutingDiagnostics draftId={draft.id} currentRevision={2} fetchDiagnostics={diagnostics} />,
      { router: false },
    );
    await expect.element(screen.getByText("Routing: proposed · prompt revision 2")).toBeVisible();
    // A repeated token shows once, so its list key stays unique.
    expect(screen.container.querySelectorAll('ul[aria-label="Not shown"] li')).toHaveLength(1);
    await screen.getByRole("button", { name: "Refresh diagnostics" }).click();
    await expect
      .element(screen.getByText("Routing diagnostics are not available for this prompt."))
      .toBeVisible();
    expect(screen.container.textContent).not.toContain("Routing: proposed");
    expect(screen.container.textContent).not.toContain("future_token");
  });

  it("says pending prompts could not be read when no read has succeeded", async () => {
    using _fixture = setupVoiceFixture();
    voice.list.mockRejectedValue(new Error("Pending read failed"));
    await using screen = await render(pending(), { router: false });
    await expect
      .element(screen.getByText("Pending prompts could not be read. Check again shortly."))
      .toBeVisible();
    expect(screen.container.textContent).not.toContain("Showing the last read");
  });

  it("keeps the editor usable when one pending read fails", async () => {
    using _fixture = setupVoiceFixture();
    using _timers = fakeTimers();
    await using screen = await render(pending(), { router: false });
    const textarea = () =>
      screen
        .getByRole("textbox", { name: "Prompt text to Review fixture" })
        .element() as HTMLTextAreaElement;
    expect(textarea().readOnly).toBe(false);
    expect(voice.sendOptions).toHaveBeenCalledOnce();
    voice.list.mockRejectedValue({ _tag: "VoiceReviewUnavailableError" });
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(screen.container.textContent).toContain(
      "Pending prompts could not be refreshed. Showing the last read.",
    );
    expect(textarea().readOnly).toBe(false);
    expect(voice.sendOptions).toHaveBeenCalledOnce();
    expect(screen.container.textContent).not.toContain("Last known");
    expect(screen.container.textContent).not.toContain("Actions are unavailable");
    await act(() => input(textarea(), "Still typing"));
    expect(voice.mutate).toHaveBeenCalledWith(draft.id, "edit-begin", {
      expected_revision: draft.revision,
    });
  });

  it("blocks actions when the pending read is forbidden or not configured", async () => {
    for (const _tag of ["VoiceReviewForbiddenError", "VoiceReviewNotConfiguredError"]) {
      using _fixture = setupVoiceFixture();
      using _timers = fakeTimers();
      const editing: VoiceReviewDraft = {
        ...draft,
        state: "editing",
        revision: draft.revision + 1,
      };
      voice.mutate.mockResolvedValueOnce({ draft: editing, edit_handle: "lease" });
      await using screen = await render(pending(), { router: false });
      const textarea = screen.getByRole("textbox", { name: "Prompt text to Review fixture" });
      const field = screen.getByRole("textbox", { name: /Additional instructions/ });
      await act(() => input(field.element() as HTMLTextAreaElement, "Local instructions"));
      const text = () => textarea.element() as HTMLTextAreaElement;
      const remove = screen.getByRole("button", {
        name: "Delete prompt to Review fixture before send",
      });
      expect(text().value).toBe(draft.text);
      voice.list
        .mockRejectedValueOnce({ _tag })
        .mockRejectedValueOnce(new Error("timeout"))
        .mockResolvedValue({ drafts: [editing] });
      for (const delay of [3_000, 30_000]) {
        await act(() => vi.advanceTimersByTimeAsync(delay));
        expect(text().readOnly).toBe(true);
        expect(text().value).toBe("");
        expect(remove.element().getAttribute("aria-disabled")).toBe("true");
        expect((field.element() as HTMLTextAreaElement).value).toBe("Local instructions");
        expect(screen.container.textContent).toContain("Actions are unavailable");
      }
      await act(() => vi.advanceTimersByTimeAsync(3_000));
      expect(text().readOnly).toBe(false);
      expect(text().value).toBe(draft.text);
      expect(remove.element().hasAttribute("aria-disabled")).toBe(false);
    }
  });

  it("does not promise manual sending after a detached source finishes saving", async () => {
    using _fixture = setupVoiceFixture();
    voice.list.mockResolvedValue({ drafts: [] });
    const store = new ReviewTimeStore();
    const settings = { source_id: draft.source_id, hold_seconds: 30, revision: 1 };
    const update = Promise.withResolvers<typeof settings>();
    const detach = store.attach(environmentId, {
      read: async () => settings,
      update: () => update.promise,
    });
    await using screen = await render(
      <ReviewTimeContext.Provider value={store}>{pending()}</ReviewTimeContext.Provider>,
      { router: false },
    );
    expect(screen.container.textContent).toContain("Nothing sends until you choose Send now");
    const saving = store.save(environmentId, 0, 1);
    await act(async () => {
      detach();
      store.attach(environmentId, null);
      update.resolve({ ...settings, hold_seconds: 0, revision: 2 });
      await saving;
    });
    expect(store.getSnapshot().get(environmentId)).toEqual({ status: "unsupported" });
    expect(screen.container.textContent).toContain("New voice prompts appear here for review");
    expect(screen.container.textContent).not.toContain("Nothing sends until you choose Send now");
    expect(screen.container.textContent).not.toContain("wait here until you send them");
  });

  it("shows a released row without prompt text and drops it after the wait", async () => {
    using _fixture = setupVoiceFixture();
    using _timers = fakeTimers();
    const secret = "Released prompt words that must not stay on screen";
    voice.list.mockResolvedValue({
      drafts: [
        { ...draft, state: "released", text: secret, command_id: "fixture-command" },
        second,
      ],
    });
    const counts = vi.fn();
    await using screen = await render(
      <EnvironmentVoiceReview
        environmentId={environmentId}
        linkedKey={`voice:${draft.id}`}
        onPendingCountChange={counts}
        recentDraftIds={new Set()}
      />,
      { router: false },
    );
    const row = () =>
      [...screen.container.querySelectorAll('ul[aria-label^="Pending prompts:"] li')].find((item) =>
        item.textContent?.includes("Review fixture"),
      );
    expect(row()?.textContent).toContain(RELEASED_WAITING_LABEL);
    expect(screen.container.textContent).not.toContain(secret);
    expect(counts).toHaveBeenLastCalledWith({ count: 1, qualifier: "" });
    await act(() => vi.advanceTimersByTimeAsync(RELEASED_WAIT_MS - 3_000));
    expect(row()?.textContent).toContain(RELEASED_WAITING_LABEL);
    await act(() => (document.activeElement as HTMLElement | null)?.blur());
    await act(() => vi.advanceTimersByTimeAsync(4_000));
    expect(row()).toBeUndefined();
    expect(screen.container.textContent).not.toContain(secret);
  });

  it("hides a sent prompt's text while later pending reads fail", async () => {
    using _fixture = setupVoiceFixture();
    using _timers = fakeTimers();
    const secret = "Sent prompt words that must leave the screen";
    const held = { ...draft, text: secret };
    voice.list.mockResolvedValue({ drafts: [held, second] });
    voice.mutate.mockResolvedValueOnce({
      draft: {
        ...held,
        revision: held.revision + 1,
        state: "released",
        command_id: "fixture-command",
      },
      edit_handle: null,
    });
    await using screen = await render(
      <EnvironmentVoiceReview
        environmentId={environmentId}
        linkedKey={`voice:${draft.id}`}
        recentDraftIds={new Set()}
      />,
      { router: false },
    );
    const row = () =>
      [...screen.container.querySelectorAll('ul[aria-label^="Pending prompts:"] li')].find((item) =>
        item.textContent?.includes("Review fixture"),
      );
    voice.list.mockRejectedValue({ _tag: "VoiceReviewUnavailableError" });
    await act(() =>
      screen.container
        .querySelector<HTMLButtonElement>('button[aria-label="Send now to Review fixture"]')!
        .click(),
    );
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(row()?.textContent).toContain(RELEASED_WAITING_LABEL);
    expect(row()?.textContent).not.toContain(secret);
    const names = [...row()!.querySelectorAll("[aria-label]")].map((element) =>
      element.getAttribute("aria-label"),
    );
    expect(names.join("\n")).not.toContain(secret);
    for (const field of screen.container.querySelectorAll("textarea")) {
      expect(field.value).not.toContain(secret);
    }
    expect(screen.container.textContent).not.toContain(secret);
  });

  it("shows visible loading text during the first pending read", async () => {
    using _fixture = setupVoiceFixture();
    voice.list.mockReturnValue(new Promise(() => undefined));
    const counts = vi.fn();
    await using screen = await render(
      <EnvironmentVoiceReview environmentId={environmentId} onPendingCountChange={counts} />,
      { router: false },
    );
    await expect.element(screen.getByText("Loading voice prompts…")).toBeVisible();
    expect(counts).not.toHaveBeenCalledWith(expect.objectContaining({ count: 0 }));
  });

  it("publishes no count when the first pending read fails", async () => {
    using _fixture = setupVoiceFixture();
    voice.list.mockRejectedValue(new Error("Pending read failed"));
    const counts = vi.fn();
    await using screen = await render(
      <EnvironmentVoiceReview environmentId={environmentId} onPendingCountChange={counts} />,
      { router: false },
    );
    await expect
      .element(screen.getByText("Pending prompts could not be read. Check again shortly."))
      .toBeVisible();
    expect(counts.mock.calls.every(([count]) => count === null)).toBe(true);
  });

  it("confirms a delete in the detail pane and moves focus there", async () => {
    using _fixture = setupVoiceFixture();
    voice.mutate.mockResolvedValueOnce({
      draft: { ...draft, revision: draft.revision + 1, state: "deleted" },
      edit_handle: null,
    });
    await using screen = await render(pending(), { router: false });
    const remove = screen.getByRole("button", {
      name: "Delete prompt to Review fixture before send",
    });
    await act(() => (remove.element() as HTMLButtonElement).click());
    expect(voice.mutate).toHaveBeenCalledExactlyOnceWith(draft.id, "delete", {
      expected_revision: draft.revision,
    });
    const notice = screen.getByRole("region", { name: "Deleted before send" });
    await expect.element(notice).toBeVisible();
    expect(document.activeElement).toBe(notice.element());
    expect(screen.container.textContent).toContain("This prompt will not be delivered.");
    expect(screen.container.textContent).not.toContain("It may now be under Queued");
  });

  it("rechecks an uncertain prompt once after it leaves the pending list", async () => {
    using _fixture = setupVoiceFixture();
    using _timers = fakeTimers();
    voice.mutate.mockRejectedValueOnce(new Error("Lost pause acknowledgement"));
    voice.get.mockResolvedValue(draft);
    await using screen = await render(pending(), { router: false });
    const pause = screen.getByRole("button", { name: "Pause prompt to Review fixture" });
    await act(() => (pause.element() as HTMLButtonElement).click());
    expect(voice.get).toHaveBeenCalledOnce();
    expect(screen.container.textContent).toContain("Outcome unknown");

    voice.list.mockResolvedValue({ drafts: [second] });
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(voice.get).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(9_000));
    expect(voice.get).toHaveBeenCalledTimes(2);
    expect(voice.mutate).toHaveBeenCalledOnce();
  });

  it("keeps unsaved instructions and requires visible text to save after a failed poll crosses expiry", async () => {
    using _fixture = setupVoiceFixture();
    using _timers = fakeTimers();
    const current = {
      ...draft,
      expires_at: new Date(Date.parse(draft.server_now) + 5_000).toISOString(),
    };
    voice.list.mockResolvedValueOnce({ drafts: [current] }).mockRejectedValue(new Error("offline"));
    voice.mutate.mockResolvedValueOnce({
      draft: { ...current, state: "editing", revision: current.revision + 1 },
      edit_handle: "lease",
    });
    await using screen = await render(pending(), { router: false });
    const textarea = screen.getByRole("textbox", { name: "Prompt text to Review fixture" });
    const field = screen.getByRole("textbox", { name: /Additional instructions/ });
    expect((textarea.element() as HTMLTextAreaElement).value).toBe(current.text);
    await act(() => input(field.element() as HTMLTextAreaElement, "Keep these local instructions"));
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(screen.container.textContent).toContain("Showing the last read");
    expect((textarea.element() as HTMLTextAreaElement).value).toBe("");
    expect((field.element() as HTMLTextAreaElement).value).toBe("Keep these local instructions");
    const save = screen.getByRole("button", {
      name: "Save prompt to Review fixture and stay paused",
    });
    await act(() => (save.element() as HTMLButtonElement).click());
    expect(voice.mutate.mock.calls.map(([, action]) => action)).toEqual(["edit-begin"]);
    expect(save.element().getAttribute("aria-disabled")).toBe("true");

    const replacement =
      "Replacement prompt\n\nAdditional instructions:\nKeep these local instructions";
    voice.mutate.mockResolvedValueOnce({
      draft: { ...current, state: "paused", revision: current.revision + 2, text: replacement },
      edit_handle: null,
    });
    await act(() => input(textarea.element() as HTMLTextAreaElement, "Replacement prompt"));
    await act(() => (save.element() as HTMLButtonElement).click());
    expect(voice.mutate).toHaveBeenLastCalledWith(current.id, "edit-save", {
      expected_revision: current.revision + 1,
      edit_handle: "lease",
      text: replacement,
    });
  });

  it("reports an all-omitted Pending sample as a lower bound", async () => {
    using _fixture = setupVoiceFixture();
    voice.list.mockResolvedValue({ drafts: [], omitted_draft_count: 2 });
    const report = vi.fn();
    await using screen = await render(
      <EnvironmentVoiceReview environmentId={environmentId} onPendingCountChange={report} />,
      { router: false },
    );
    expect(report).toHaveBeenLastCalledWith({ count: 0, qualifier: "+" });
    expect(screen.container.textContent).toContain("No readable prompts in this sample.");
    expect(screen.container.textContent).not.toContain("Nothing waiting for review.");
  });

  it("notes pending prompts the server could not read", async () => {
    using _fixture = setupVoiceFixture();
    voice.list.mockResolvedValue({ drafts: [draft, second], omitted_draft_count: 2 });
    await using screen = await render(pending(), { router: false });
    await expect
      .element(screen.getByText("2 prompts could not be read and are not shown."))
      .toBeVisible();
  });

  it("runs no 1s interval while hidden on Queued yet withdraws captured text promptly at expiry", async () => {
    using _fixture = setupVoiceFixture();
    using _timers = fakeTimers();
    const secret = "Expiring secret while viewing Queued";
    const expiring = {
      ...draft,
      text: secret,
      expires_at: new Date(Date.parse(draft.server_now) + 5_000).toISOString(),
    };
    voice.list
      .mockResolvedValueOnce({ drafts: [expiring] })
      .mockRejectedValue(new Error("offline"));
    const intervalSpy = vi.spyOn(window, "setInterval");
    try {
      const renderPane = (pane: "pending" | "queued") => (
        <EnvironmentVoiceReview
          environmentId={environmentId}
          pane={pane}
          linkedKey={`voice:${expiring.id}`}
        />
      );
      await using screen = await render(renderPane("queued"), { router: false });
      const oneSecondIntervals = () =>
        intervalSpy.mock.calls.filter(([, delay]) => delay === 1000).length;
      expect(oneSecondIntervals()).toBe(0);
      expect(screen.container.textContent).toContain(secret);

      // Even while hidden on Queued, the exact retention deadline timer withdraws the secret.
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(oneSecondIntervals()).toBe(0);
      expect(screen.container.textContent).not.toContain(secret);
      for (const field of screen.container.querySelectorAll("textarea")) {
        expect(field.value).not.toContain(secret);
      }

      // Switching to Pending with an active held countdown starts the leaf 1s ticker; switching back stops it.
      await act(() => screen.rerender(renderPane("pending")));
      expect(oneSecondIntervals()).toBe(1);
    } finally {
      intervalSpy.mockRestore();
    }
  });
});
