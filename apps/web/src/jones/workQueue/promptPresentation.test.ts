import { describe, expect, it } from "vite-plus/test";
import type { VoiceReviewDraft } from "@t3tools/contracts/voiceReview";
import { voiceReviewRecentFixture } from "@t3tools/client-runtime/voice-review/fixtures";
import type { PromptDestination, PromptItem, WorkQueueItem } from "./promptItems";
import {
  assignmentReasonLabel,
  assignmentStateLabel,
  assignmentSummary,
  blockedReasonLabel,
  deliveryOmissionCopy,
  destinationAssignment,
  destinationNeedsAttention,
  draftStateLabel,
  draftStatus,
  itemStatus,
  NEEDS_DESTINATION,
  promptProgressSteps,
  queueStateLabel,
  queueUnavailableMessage,
  requestKindLabel,
  routingStateLabel,
  textStateLabel,
  turnNeedsAttention,
  turnStateLabel,
  voiceProbeFailure,
  voiceProbeMessage,
} from "./promptPresentation";

const draft = (overrides: Partial<VoiceReviewDraft> = {}): VoiceReviewDraft => ({
  ...voiceReviewRecentFixture.entries[1]!.draft,
  ...overrides,
});
const local = {
  seconds: null,
  busy: false,
  uncertain: false,
  conflict: false,
  ownsEdit: false,
  unavailable: false,
  manualSend: true,
};
const queueItem = (overrides: Record<string, unknown> = {}) =>
  ({
    request_id: "request",
    workstream_id: "workstream",
    canonical_binding: null,
    entry_kind: "ordinary",
    request_kind: "initial",
    lane: "normal",
    queue_state: "queued",
    submitted_at_ms: 1000,
    target: { host_id: "host", environment_ref: "env", thread_id: "thread" },
    dispatch_status: "accepted",
    native_command_status: null,
    finish_line: "not_tracked",
    ...overrides,
  }) as WorkQueueItem;
const destination = (overrides: Partial<PromptDestination> = {}): PromptDestination => ({
  key: "request",
  deliveryId: null,
  queueRequestId: "request",
  threadId: "thread",
  targetEnvironmentRef: "env",
  targetHostId: "host",
  backend: null,
  instance: null,
  queueItem: queueItem(),
  handoff: null,
  ...overrides,
});
const item = (overrides: Partial<PromptItem> = {}): PromptItem => ({
  key: "queue:request",
  stage: "queued",
  origin: "queue",
  draft: null,
  entry: null,
  text: { kind: "not_carried" },
  destinations: [destination()],
  unlinkedDeliveries: null,
  time: 1000,
  timeKind: "submitted",
  ...overrides,
});
const handoff = (providerState?: "pending" | "running" | "error") => ({
  id: "request",
  text: null,
  target: { threadId: "thread", label: null },
  sentAt: 1500,
  confirmation: {
    status: "confirmed" as const,
    kind: "handoff-receipt" as const,
    receiptId: "receipt",
    source: "source",
  },
  sourceLabel: null,
  workstreams: [],
  ...(providerState ? { providerState } : {}),
});

it("reports a split handoff total only when all siblings are accounted for", () => {
  const entry = voiceReviewRecentFixture.entries[0]!;
  const deliveries = Array.from({ length: 2 }, (_, index) => ({
    delivery_id: `delivery-${index}`,
    queue_request_id: `request-${index}`,
    payload_sha256: "a".repeat(64),
    destination: { backend: "t3", instance: "env", thread_id: "thread", project_id: null },
  }));
  const sent = item({
    stage: "sent",
    origin: "voice",
    entry: { ...entry, queue_delivery_links: { status: "ready", reason: null, deliveries } },
  });
  expect(itemStatus(sent).label).toBe("1 handed off · total unknown");
  expect(
    itemStatus({
      ...sent,
      entry: {
        ...entry,
        queue_delivery_links: {
          status: "ready",
          reason: null,
          deliveries,
          unlinked_delivery_count: 0,
        },
      },
    }).label,
  ).toBe("1 of 2 handed off");
});

describe("pending draft status", () => {
  it("applies local state before the server state", () => {
    const held = draft({ state: "held" });
    expect(draftStatus(held, { ...local, unavailable: true, busy: true }).label).toBe("Last known");
    expect(draftStatus(held, { ...local, busy: true, uncertain: true }).label).toBe("Working…");
    expect(draftStatus(held, { ...local, uncertain: true, conflict: true }).label).toBe(
      "Outcome unknown",
    );
    expect(draftStatus(held, { ...local, conflict: true }).label).toBe("Changed elsewhere");
  });
  it("labels every draft state with the review countdown where known", () => {
    expect(draftStatus(draft({ state: "held" }), { ...local, seconds: 12 }).label).toBe(
      "12s to review",
    );
    // A source's older, longer timer reads as minutes and seconds.
    expect(draftStatus(draft({ state: "held" }), { ...local, seconds: 165 }).label).toBe(
      "2:45 to review",
    );
    // Review time off (no countdown) and an elapsed countdown both wait for a person.
    expect(draftStatus(draft({ state: "held" }), local)).toMatchObject({
      label: "Waiting for you",
      explanation: "No countdown. It sends only when you choose Send now.",
    });
    expect(draftStatus(draft({ state: "held" }), { ...local, seconds: 0 })).toMatchObject({
      label: "Waiting for you",
      explanation: "Review time is over. It sends only when you choose Send now.",
    });
    expect(draftStatus(draft({ state: "paused" }), { ...local, seconds: 4 }).label).toBe(
      "Paused · 4s left",
    );
    expect(draftStatus(draft({ state: "paused" }), { ...local, seconds: 0 })).toMatchObject({
      label: "Paused",
      explanation: "It sends only when you choose Send now.",
    });
    expect(draftStatus(draft({ state: "paused" }), local).label).toBe("Paused");
    // Without a review-time read (older source, still loading, failed or refused) the release
    // behavior is unknown: the copy neither promises nor rules out an automatic release.
    const older = { ...local, manualSend: false };
    const unknownRelease =
      "Whether this source sends a prompt by itself is unknown. Choose Send now when it's ready, or Pause to keep it here.";
    expect(draftStatus(draft({ state: "held" }), { ...older, seconds: 165 })).toMatchObject({
      label: "2:45 left",
      explanation: unknownRelease,
    });
    expect(draftStatus(draft({ state: "held" }), { ...older, seconds: 0 })).toMatchObject({
      label: "Review time over",
      explanation: unknownRelease,
    });
    expect(draftStatus(draft({ state: "held" }), older)).toMatchObject({
      label: "Held",
      explanation: unknownRelease,
    });
    for (const seconds of [null, 0, 165]) {
      const { label, explanation } = draftStatus(draft({ state: "held" }), { ...older, seconds });
      expect(`${label} ${explanation}`).not.toMatch(/Releas|only when you choose|won't send/);
    }
    expect(draftStatus(draft({ state: "paused" }), older).explanation).toBe(
      "It won't send by itself while paused. Choose Send now when it's ready.",
    );
    expect(draftStatus(draft({ state: "editing" }), { ...local, ownsEdit: true }).label).toBe(
      "Editing",
    );
    expect(draftStatus(draft({ state: "editing" }), local)).toMatchObject({
      label: "Being edited elsewhere",
      tone: "warning",
    });
    expect(draftStatus(draft({ state: "released" }), local).label).toBe("Released");
    expect(draftStatus(draft({ state: "deleted" }), local).label).toBe("Deleted");
    expect(draftStatus(draft({ state: "expired" }), local).label).toBe("Expired");
    expect(draftStatus(draft({ state: "future" as VoiceReviewDraft["state"] }), local).label).toBe(
      "Unrecognized state (future)",
    );
  });
  it("explains a missing destination without offering to set one", () => {
    const status = draftStatus(draft({ state: "blocked", reason: "route_required" }), local);
    expect(status.label).toBe("Blocked · Needs a destination");
    expect(status.explanation).toBe(NEEDS_DESTINATION);
    expect(draftStatus(draft({ state: "blocked", reason: "capacity" }), local).label).toBe(
      "Blocked · Destination at capacity",
    );
  });
  it("keeps unknown and missing values visible", () => {
    expect(blockedReasonLabel(null)).toBe("Reason not reported");
    expect(blockedReasonLabel("new_reason")).toBe("Unrecognized reason (new_reason)");
    expect(draftStateLabel(undefined)).toBe("State unknown");
    expect(draftStateLabel("paused")).toBe("Paused");
  });
});

describe("routing, queue and turn labels", () => {
  it("names each routing state", () => {
    expect(routingStateLabel(null, null).label).toBe("Destination not observed yet");
    expect(routingStateLabel("unclassified", null).label).toBe("Not routed yet");
    expect(routingStateLabel("classifying", null).label).toBe("Choosing a destination…");
    expect(routingStateLabel("proposed", "thread-a")).toEqual({
      label: "Proposed: thread-a",
      detail: "Will go here on release.",
    });
    expect(routingStateLabel("frozen", null).label).toBe(
      "Destination locked: destination not reported",
    );
    expect(routingStateLabel("awaiting_dependency", null, ["a", "b"]).label).toBe(
      "Waiting on 2 earlier prompts",
    );
    expect(routingStateLabel("awaiting_dependency", null, ["a"]).label).toBe(
      "Waiting on 1 earlier prompt",
    );
    expect(routingStateLabel("owner_required", null).label).toBe("Needs your decision");
    expect(routingStateLabel("later", null).label).toBe("Unrecognized routing state (later)");
  });
  it("labels queue states without claiming a handoff", () => {
    expect(queueStateLabel(null).label).toBe("Queue intake not observed");
    expect(queueStateLabel("observed_terminal").label).toBe(
      "Ended in queue · handoff not confirmed",
    );
    expect(queueStateLabel("held").tone).toBe("warning");
    expect(queueStateLabel("new").label).toBe("Unrecognized queue state (new)");
  });
  it("labels turns and request kinds", () => {
    expect(turnStateLabel("pending")).toBe("Turn not started");
    expect(turnStateLabel(undefined)).toBe("Not observed");
    expect(turnNeedsAttention("error")).toBe(true);
    expect(turnNeedsAttention("running")).toBe(false);
    expect(requestKindLabel("owner_followup")).toBe("Follow-up");
    expect(requestKindLabel(null)).toBe("Queue request");
  });
  it("explains why queue metadata is unavailable", () => {
    expect(queueUnavailableMessage("source_unavailable")).toBe("the source cannot be read");
    expect(queueUnavailableMessage("other")).toBe("the source reported other");
  });
  it("labels text states", () => {
    expect(textStateLabel({ kind: "available", text: "literal" })).toBe("literal");
    expect(textStateLabel({ kind: "deleted" })).toBe("Text deleted");
    expect(textStateLabel({ kind: "expired" })).toBe("Text expired");
    expect(textStateLabel({ kind: "not_carried" })).toBe("Text not available for this request");
    expect(textStateLabel({ kind: "unavailable" })).toBe("Prompt text is unavailable.");
  });
});

describe("assignments", () => {
  const name = (id: string) => `Name of ${id}`;
  const base = {
    workstream_id: "desired",
    observed_workstream_id: null,
    reason: "assignment_pending",
  } as const;
  it("summarizes each assignment outcome", () => {
    expect(assignmentSummary({ ...base, state: "satisfied" }, name)).toBe("In Name of desired");
    expect(assignmentSummary({ ...base, state: "issued" }, name)).toBe(
      "Assigning to Name of desired…",
    );
    expect(
      assignmentSummary(
        {
          ...base,
          state: "conflict",
          observed_workstream_id: "other",
          reason: "assignment_conflict",
        },
        name,
      ),
    ).toBe("Thread is in Name of other; the queue asked for Name of desired");
    expect(
      assignmentSummary(
        { ...base, state: "rejected", reason: "assignment_rejected:thread_not_found" },
        name,
      ),
    ).toBe("Could not assign: Thread not found");
    expect(
      assignmentSummary({ ...base, state: "cancelled", reason: "assignment_cancelled" }, name),
    ).toBe("Cancelled: Assignment cancelled");
  });
  it("keeps unrecognized assignment values visible", () => {
    expect(assignmentStateLabel("permanent")).toBe("Permanent hold");
    expect(assignmentStateLabel("new")).toBe("Unrecognized assignment state (new)");
    expect(assignmentReasonLabel("new")).toBe("Unrecognized assignment reason (new)");
  });
  it("reads an assignment only from a queue item that carries one", () => {
    expect(destinationAssignment(null)).toBeUndefined();
    expect(destinationAssignment(destination())).toBeUndefined();
    const assignment = { ...base, state: "conflict" };
    const withAssignment = destination({ queueItem: queueItem({ assignment }) });
    expect(destinationAssignment(withAssignment)).toEqual(assignment);
    expect(destinationNeedsAttention(withAssignment)).toBe(true);
    expect(destinationNeedsAttention(destination())).toBe(false);
    expect(
      destinationNeedsAttention(destination({ queueItem: queueItem({ queue_state: "held" }) })),
    ).toBe(true);
  });
});

describe("item status and progress", () => {
  it("never calls a queued item sent and qualifies Sent by the turn", () => {
    expect(itemStatus(item()).label).toBe("Queued");
    expect(itemStatus(item({ destinations: [] })).label).toBe(
      "Released · queue intake not observed",
    );
    const sent = item({
      stage: "sent",
      destinations: [destination({ handoff: handoff("pending") })],
    });
    expect(itemStatus(sent)).toMatchObject({ label: "Handed off", tone: "success" });
    expect(
      itemStatus(
        item({ stage: "sent", destinations: [destination({ handoff: handoff("error") })] }),
      ).tone,
    ).toBe("warning");
  });
  it("reports terminal queue evidence without contradicting a correlated handoff", () => {
    const terminal = queueItem({ queue_state: "observed_terminal" });
    const sent = promptProgressSteps(
      item({ stage: "sent" }),
      destination({ queueItem: terminal, handoff: handoff("pending") }),
    );
    expect(sent[3]!.detail).toBe("Queue entry ended · normal lane");
    expect(sent[4]!.detail).toBe("Handoff confirmed");
    const queued = promptProgressSteps(item(), destination({ queueItem: terminal }));
    expect(queued[3]!.detail).toBe("Ended in queue · handoff not confirmed · normal lane");
    expect(queued[4]!.status).toBe("not_observed");
  });
  it("reports each step from its own evidence and never tracks completion", () => {
    const queued = promptProgressSteps(item(), destination());
    expect(queued.map((step) => [step.key, step.status])).toEqual([
      ["captured", "not_applicable"],
      ["held", "not_applicable"],
      ["released", "not_applicable"],
      ["queued", "observed"],
      ["handoff", "not_observed"],
      ["turn", "not_observed"],
      ["finished", "not_applicable"],
    ]);
    expect(queued.at(-1)!.detail).toBe("Not tracked");
    const pending = promptProgressSteps(
      item({
        stage: "pending",
        origin: "voice",
        draft: draft({ state: "held" }),
        destinations: [],
      }),
      null,
      { label: "3s to review", tone: "info", explanation: null },
    );
    expect(pending[1]).toMatchObject({ status: "current", detail: "3s to review" });
    expect(pending[2]!.status).toBe("not_observed");
    const sent = promptProgressSteps(
      item({
        stage: "sent",
        origin: "voice",
        draft: draft({ state: "released", command_id: "c" }),
      }),
      destination({ handoff: handoff("pending") }),
    );
    expect(sent.map((step) => step.status)).toEqual([
      "observed",
      "observed",
      "observed",
      "observed",
      "observed",
      "observed",
      "not_applicable",
    ]);
    expect(sent[1]!.detail).toBe("Review hold ended");
    expect(sent[5]!.detail).toBe("Turn not started");
  });
});

describe("remembered handoffs, omissions and source checks", () => {
  const remembered = item({
    stage: "sent",
    origin: "voice",
    confirmation: "remembered",
    time: 1500,
    timeKind: "handoff",
    destinations: [
      destination({ key: "a", queueItem: null, handoff: null, rememberedSentAt: 1500 }),
      destination({ key: "b", queueItem: null, handoff: null, rememberedSentAt: 900 }),
      destination({ key: "c", queueItem: null, handoff: null, rememberedSentAt: null }),
    ],
  });
  it("uses each remembered destination's own handoff time and never the row's", () => {
    const times = remembered.destinations.map(
      (target) => promptProgressSteps(remembered, target)[4]!.time,
    );
    expect(times).toEqual([1500, 900, null]);
  });
  it("says a remembered row left the queue sample instead of that intake was not observed", () => {
    const queued = (row: PromptItem) => promptProgressSteps(row, row.destinations[0]!)[3]!;
    expect(queued(remembered)).toMatchObject({
      status: "not_observed",
      detail: "No longer in the queue sample",
    });
    expect(queued({ ...remembered, confirmation: "current" })).toMatchObject({
      detail: "Queue intake not observed",
    });
  });
  it("labels a remembered handoff without claiming a current receipt", () => {
    expect(itemStatus(remembered)).toMatchObject({
      label: "Handed off · confirmed earlier, no longer in the queue sample",
      tone: "neutral",
    });
    expect(itemStatus(remembered).explanation).toContain("no receipt");
    const steps = promptProgressSteps(remembered, remembered.destinations[0]!);
    expect(steps[4]).toMatchObject({
      status: "observed",
      detail: "Confirmed by an earlier sample · no longer in the queue sample",
      time: 1500,
    });
    expect(steps[5]!.status).toBe("not_observed");
  });
  it("labels the three delivery omissions and keeps today's copy otherwise", () => {
    const entry = voiceReviewRecentFixture.entries[0]!;
    const queued = (
      queue_delivery_omission?: "none" | "no_command" | "text_retention" | "unknown",
    ) =>
      itemStatus(
        item({
          origin: "voice",
          entry:
            queue_delivery_omission === undefined ? entry : { ...entry, queue_delivery_omission },
          destinations: [],
        }),
      ).label;
    expect(queued("text_retention")).toBe("Released · delivery details not shown");
    expect(queued("no_command")).toBe("Released · no queue command reported");
    for (const value of ["unknown", "none", undefined] as const)
      expect(queued(value)).toBe("Released · queue intake not observed");
    expect(deliveryOmissionCopy("text_retention").detail).toBe(
      "Delivery details aren't shown because this prompt's text is no longer kept on the voice source.",
    );
    expect(deliveryOmissionCopy("unknown").detail).toBe(
      "Delivery details aren't available from this server version.",
    );
    expect(deliveryOmissionCopy("none")).toEqual({ status: null, detail: null });
    expect(deliveryOmissionCopy(undefined)).toEqual({ status: null, detail: null });
    // The retention copy never claims links were deleted, will not return, or were not delivered.
    for (const text of Object.values(deliveryOmissionCopy("text_retention")))
      expect(text).not.toMatch(/deleted|never|not delivered|will not/i);
  });
  it("hedges source-check copy when the capability flag is absent", () => {
    expect(voiceProbeFailure({ _tag: "VoiceReviewNotConfiguredError" })).toBe("not_configured");
    for (const _tag of [
      "VoiceReviewUnavailableError",
      "RemoteEnvironmentAuthTimeoutError",
      "RemoteEnvironmentAuthFetchError",
    ])
      expect(voiceProbeFailure({ _tag })).toBe("not_responding");
    expect(voiceProbeFailure({ _tag: "VoiceReviewForbiddenError" })).toBe("other");
    expect(voiceProbeFailure(new Error("x"))).toBe("other");
    expect(voiceProbeMessage("not_configured", "VPS", false)).toBe(
      "Prompt review is not set up on VPS.",
    );
    expect(voiceProbeMessage("not_responding", "VPS", true)).toBe(
      "Prompt review on VPS is not responding.",
    );
    expect(voiceProbeMessage("other", "VPS", false)).toBe(
      "Prompt review could not be reached on VPS. Its server may predate prompt review.",
    );
    expect(voiceProbeMessage("other", "VPS", true)).toBe(
      "Prompt review could not be checked on VPS.",
    );
    for (const failure of ["not_configured", "not_responding", "other"] as const)
      for (const flagged of [true, false])
        expect(voiceProbeMessage(failure, "VPS", flagged)).not.toMatch(/not supported/i);
  });
});
