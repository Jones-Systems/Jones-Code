import { describe, expect, it, vi } from "vite-plus/test";
import type {
  RemoteAdmissionDispatchResult,
  RemoteAdmissionLaunchDiagnosis,
  RemoteAdmissionLaunchResult,
  RemoteAdmissionReviewItem,
} from "@t3tools/contracts/jones/remoteAdmissionReview";
import {
  createCanonicalReviewClient,
  type ReviewTransport,
} from "@t3tools/client-runtime/jones/remoteAdmission/adapter";
import type { Item } from "@t3tools/client-runtime/jones/remoteAdmission/controller";
import {
  hasRecoveryDetails,
  launchContradictionText,
  recoveryDetailsText,
  requestOutcomeLabel,
  requestOutcomeReason,
  requestOutcomeReasonText,
  resolvedOutcomeDetail,
  unresolvedExplanation,
} from "./outcomePresentation";
import { admissionFixture } from "./testFixtures";

function transportFor(result: RemoteAdmissionLaunchResult) {
  const item: RemoteAdmissionReviewItem = {
    record: admissionFixture({ status: "dispatched" }),
    extension: {
      grantable: false,
      grantUnavailableReason: null,
      grant: null,
      evaluator: null,
      blocked: null,
      accessBasis: null,
      attemptId: null,
      result,
      recoveredResult: null,
      originNotifiedAt: null,
      retryEligible: false,
      recheckEligible: false,
    },
  };
  const unused = vi.fn(async () => {
    throw new Error("Unexpected transport operation");
  });
  const transport: ReviewTransport = {
    capabilities: unused,
    review: unused,
    item: vi.fn(async () => item),
    grants: unused,
    decision: unused,
    updateGrant: unused,
    revokeGrant: unused,
    restoreGrant: unused,
    retry: unused,
    recheck: unused,
    changes: unused,
  };
  return { transport, item, unused };
}
it.each(["not_created", "unknown", "refused", "created"] as const)(
  "retains canonical %s evidence despite a dispatched V1 record",
  async (outcome) => {
    const result: RemoteAdmissionLaunchResult = {
      outcome,
      stages: {
        creation: outcome === "created" ? "confirmed" : outcome,
        availability: "unknown",
        initialMessage: outcome === "not_created" || outcome === "refused" ? "none" : "unconfirmed",
        preparation: "ready",
        providerProgress: "not_started",
      },
      threadId: null,
      recordedAt: "2026-11-17T13:00:00Z",
      reasonCode: "synthetic_receiver_evidence",
    };
    const f = transportFor(result);
    const mapped = await createCanonicalReviewClient(f.transport).lookup(
      f.item.record.id,
      f.item.record.bindingDigest,
    );
    expect(mapped.record.status).toBe("dispatched");
    expect(mapped.launchResult).toEqual(result);
    expect(mapped.originalLaunchResult).toEqual(result);
    expect(mapped.outcome).toBe(outcome === "refused" ? "failed" : outcome);
    expect(mapped.reason).toBe(result.reasonCode);
    expect(mapped).not.toHaveProperty("locator");
    expect(f.unused).not.toHaveBeenCalled();
  },
);
it("preserves original evidence when a recovered result supplies the displayed stages", async () => {
  const original: RemoteAdmissionLaunchResult = {
    outcome: "unknown",
    stages: {
      creation: "unknown",
      availability: "unknown",
      initialMessage: "unconfirmed",
      preparation: "unknown",
      providerProgress: "unknown",
    },
    threadId: null,
    recordedAt: "2026-11-17T13:00:00Z",
    reasonCode: "interrupted",
  };
  const f = transportFor(original);
  const recovered: RemoteAdmissionLaunchResult = {
    ...original,
    outcome: "created",
    threadId: "confirmed-destination",
    stages: {
      ...original.stages,
      creation: "confirmed",
      availability: "available",
      initialMessage: "accepted",
    },
    reasonCode: "receipt_and_shell_confirmed",
  };
  const recoveredItem: RemoteAdmissionReviewItem = {
    ...f.item,
    extension: {
      ...f.item.extension,
      recoveredResult: {
        admissionId: f.item.record.id,
        revision: 1,
        result: recovered,
        evidence: {
          evidenceDigest: "c".repeat(64),
          observedAt: recovered.recordedAt,
          identityPath: "hashed",
          creationCommandId: "creation-command",
          initialMessageCommandId: "creation-command:initial-message",
          abandonedClaim: true,
          readsComplete: true,
          contradictions: [],
        },
      },
    },
  };
  f.transport.item = vi.fn(async () => recoveredItem);
  const mapped = await createCanonicalReviewClient(f.transport).lookup(f.item.record.id);
  expect(mapped.launchResult).toEqual(recovered);
  expect(mapped.originalLaunchResult).toEqual(original);
  expect(f.item.extension.result).toEqual(original);
  expect(f.unused).not.toHaveBeenCalled();
});

const extension = (
  patch: Partial<RemoteAdmissionReviewItem["extension"]> = {},
): RemoteAdmissionReviewItem["extension"] => ({
  grantable: false,
  grantUnavailableReason: null,
  grant: null,
  evaluator: null,
  blocked: null,
  accessBasis: null,
  attemptId: null,
  result: null,
  recoveredResult: null,
  originNotifiedAt: null,
  retryEligible: false,
  recheckEligible: false,
  ...patch,
});
const sendRecord = (status: "held" | "dispatched" = "dispatched") => {
  const base = admissionFixture({ status });
  return {
    ...base,
    envelope: {
      ...base.envelope,
      operation: "t3_thread_send",
      target: { ...base.envelope.target, threadId: "target-thread" },
    },
  };
};
const sendClient = (wire: RemoteAdmissionReviewItem, recheck?: ReviewTransport["recheck"]) => {
  const unused = vi.fn(async () => {
    throw new Error("Unexpected transport operation");
  });
  const transport: ReviewTransport = {
    capabilities: unused,
    review: unused,
    item: vi.fn(async () => wire),
    grants: unused,
    decision: unused,
    updateGrant: unused,
    revokeGrant: unused,
    restoreGrant: unused,
    retry: unused,
    recheck: recheck ?? unused,
    changes: unused,
  };
  return { transport, client: createCanonicalReviewClient(transport) };
};
const dispatchFor = (
  outcome: RemoteAdmissionDispatchResult["outcome"],
  patch: Partial<RemoteAdmissionDispatchResult> = {},
): RemoteAdmissionDispatchResult => ({
  outcome,
  reasonCode: outcome === "success" ? "dispatched" : "send_rejected",
  errorCode: outcome === "success" ? null : "send_rejected",
  message: outcome === "success" ? null : "The target thread is archived.",
  ...patch,
});

it.each([
  ["success", "succeeded", "Message delivered"],
  ["failure", "failed", "Message not delivered"],
  ["unknown", "unknown", "Delivery unknown · do not resend"],
] as const)(
  "maps a dispatched send with a %s result to %s and never calls it Dispatched",
  async (outcome, mapped, label) => {
    const dispatch = dispatchFor(outcome);
    const wire: RemoteAdmissionReviewItem = {
      record: sendRecord(),
      extension: extension({ dispatch, recheckEligible: outcome === "unknown" }),
    };
    const { client, transport } = sendClient(wire);
    const item = await client.lookup(wire.record.id, wire.record.bindingDigest);
    expect(item.outcome).toBe(mapped);
    expect(item.dispatchResult).toEqual(dispatch);
    expect(item.launchResult).toBeNull();
    expect(item.canRecheck).toBe(outcome === "unknown");
    expect(requestOutcomeLabel(item)).toBe(label);
    expect(requestOutcomeLabel(item)).not.toContain("Dispatched");
    expect(item.reason).toBe(dispatch.message ?? dispatch.reasonCode);
    expect(requestOutcomeReason(item)).toBe(dispatch.message ?? dispatch.reasonCode);
    expect(transport.recheck).not.toHaveBeenCalled();
  },
);
it("labels other operations by their own dispatch result", async () => {
  const base = admissionFixture({ status: "dispatched" });
  const record = { ...base, envelope: { ...base.envelope, operation: "schedule_task" } };
  const labelFor = async (dispatch: RemoteAdmissionDispatchResult) =>
    requestOutcomeLabel(
      await sendClient({ record, extension: extension({ dispatch }) }).client.lookup(record.id),
    );
  expect(await labelFor(dispatchFor("success"))).toBe("Completed");
  expect(await labelFor(dispatchFor("failure"))).toBe("Request failed");
  expect(await labelFor(dispatchFor("unknown"))).toBe("Outcome unknown · do not resend");
});
it("keeps an older receiver's unclassified dispatch honest instead of calling it delivered", async () => {
  const wire: RemoteAdmissionReviewItem = { record: sendRecord(), extension: extension() };
  const item = await sendClient(wire).client.lookup(wire.record.id);
  expect(item.outcome).toBeNull();
  expect(item.dispatchResult).toBeNull();
  expect(item.launchDiagnosis).toBeNull();
  expect(requestOutcomeLabel(item)).toBe("Dispatch recorded · delivery unconfirmed");
  expect(hasRecoveryDetails(item)).toBe(true);
});
it("does not present a grant-eligibility reason as the request's outcome reason", async () => {
  const wire: RemoteAdmissionReviewItem = {
    record: sendRecord("held"),
    extension: extension({ grantUnavailableReason: "operation_not_covered" }),
  };
  const item = await sendClient(wire).client.lookup(wire.record.id);
  expect(item.reason).toBeNull();
  expect(requestOutcomeReason(item)).toBe(wire.record.reason);
  expect(JSON.stringify(item)).not.toContain("operation_not_covered");
});
it("maps a launch diagnosis and explains every contradiction with its code", async () => {
  const diagnosis: RemoteAdmissionLaunchDiagnosis = {
    reasonCode: "contradictory_evidence",
    contradictions: [
      "invalid_receipt",
      "both_identities",
      "shell_without_creation",
      "project_mismatch",
      "message_without_creation",
      "rejected_creation_with_effect",
    ],
    observedAt: "2026-12-05T10:00:00Z",
  };
  const unknownResult: RemoteAdmissionLaunchResult = {
    outcome: "unknown",
    stages: {
      creation: "unknown",
      availability: "unknown",
      initialMessage: "unconfirmed",
      preparation: "unknown",
      providerProgress: "unknown",
    },
    threadId: null,
    recordedAt: "2026-12-05T09:00:00Z",
    reasonCode: "contradictory_evidence",
  };
  const wire: RemoteAdmissionReviewItem = {
    record: admissionFixture({ status: "dispatched" }),
    extension: extension({
      result: unknownResult,
      launchDiagnosis: diagnosis,
      recheckEligible: true,
    }),
  };
  const item = await sendClient(wire).client.lookup(wire.record.id);
  expect(item.launchDiagnosis).toEqual(diagnosis);
  const lines = unresolvedExplanation(item.launchDiagnosis);
  expect(lines).toHaveLength(7);
  expect(lines[0]).toContain("(contradictory_evidence)");
  for (const code of diagnosis.contradictions) {
    expect(launchContradictionText(code)).toContain(`(${code})`);
    expect(launchContradictionText(code)).not.toBe(`The receiver's evidence conflicts (${code})`);
  }
  expect(launchContradictionText("future_code")).toBe(
    "The receiver's evidence conflicts (future_code)",
  );
  expect(unresolvedExplanation(null)).toEqual([]);
});
it("copies dispatch results, diagnosis and contradictions into the recovery details", async () => {
  const dispatch = dispatchFor("unknown", { reasonCode: "receipt_unavailable" });
  const sent = await sendClient({
    record: sendRecord(),
    extension: extension({ dispatch, recheckEligible: true }),
  }).client.lookup("synthetic-request");
  const sentText = recoveryDetailsText("receiver-1", sent, "https://example.test/requests");
  expect(sentText).toContain(`Dispatch result: ${JSON.stringify(dispatch)}`);
  expect(sentText).toContain("Observed outcome: Delivery unknown · do not resend");
  expect(sentText).not.toContain("Launch diagnosis:");
  const diagnosis: RemoteAdmissionLaunchDiagnosis = {
    reasonCode: "contradictory_evidence",
    contradictions: ["both_identities", "project_mismatch"],
    observedAt: "2026-12-05T10:00:00Z",
  };
  const launch: Item = { ...sent, dispatchResult: null, launchDiagnosis: diagnosis };
  const launchText = recoveryDetailsText("receiver-1", launch, "https://example.test/requests");
  expect(launchText).toContain(`Launch diagnosis: ${JSON.stringify(diagnosis)}`);
  expect(launchText).toContain("(both_identities)");
  expect(launchText).toContain("(project_mismatch)");
  expect(launchText).not.toContain("Dispatch result:");
});
it("only offers recovery details for a non-launch request that needs recovery", async () => {
  const lookup = async (dispatch: RemoteAdmissionDispatchResult) =>
    sendClient({ record: sendRecord(), extension: extension({ dispatch }) }).client.lookup("x");
  expect(hasRecoveryDetails(await lookup(dispatchFor("success")))).toBe(false);
  expect(hasRecoveryDetails(await lookup(dispatchFor("failure")))).toBe(true);
  expect(hasRecoveryDetails(await lookup(dispatchFor("unknown")))).toBe(true);
  expect(requestOutcomeReasonText(await lookup(dispatchFor("failure")))).toBe(
    "The target thread is archived.",
  );
  expect(requestOutcomeReasonText(await lookup(dispatchFor("failure", { message: null })))).toBe(
    "send rejected",
  );
});
describe("Recheck", () => {
  const diagnosis: RemoteAdmissionLaunchDiagnosis = {
    reasonCode: "receipt_unavailable",
    contradictions: [],
    observedAt: "2026-12-05T10:00:00Z",
  };
  const unknownWire: RemoteAdmissionReviewItem = {
    record: sendRecord(),
    extension: extension({ dispatch: dispatchFor("unknown"), recheckEligible: true }),
  };
  const recheckInput = {
    action: "recheck" as const,
    id: unknownWire.record.id,
    bindingDigest: unknownWire.record.bindingDigest,
    commandId: "recheck-command",
  };
  it("reports an inconclusive answer as a diagnosis, not as an error", async () => {
    const recheck = vi.fn(async () => ({ item: unknownWire, recoveredResult: null, diagnosis }));
    const { client } = sendClient(unknownWire, recheck);
    const result = await client.mutate(recheckInput);
    expect(recheck).toHaveBeenCalledExactlyOnceWith({
      id: unknownWire.record.id,
      bindingDigest: unknownWire.record.bindingDigest,
    });
    expect(result.item?.outcome).toBe("unknown");
    expect(result.inconclusiveRecheck).toEqual({ diagnosis });
  });
  it("does not call a settled send inconclusive when it no longer has an unknown outcome", async () => {
    const settled: RemoteAdmissionReviewItem = {
      ...unknownWire,
      extension: extension({ dispatch: dispatchFor("success", { reasonCode: "delivered" }) }),
    };
    const { client } = sendClient(
      settled,
      vi.fn(async () => ({ item: settled, recoveredResult: null })),
    );
    const result = await client.mutate(recheckInput);
    expect(result.item?.outcome).toBe("succeeded");
    expect(result.inconclusiveRecheck).toBeUndefined();
  });
});

it("keeps prior evaluator hold reasons out of resolved notification details while surfacing dispatch failures", async () => {
  const heldReasonRecord = (status: "dispatched" | "denied") => ({
    ...sendRecord(),
    status,
    category: "evaluation_unavailable" as const,
    reason: "Evaluator service unavailable",
  });
  const succeeded = await sendClient({
    record: heldReasonRecord("dispatched"),
    extension: extension({ dispatch: dispatchFor("success") }),
  }).client.lookup("synthetic-request");
  expect(resolvedOutcomeDetail(succeeded)).toBeNull();

  const denied = await sendClient({
    record: heldReasonRecord("denied"),
    extension: extension(),
  }).client.lookup("synthetic-request");
  expect(resolvedOutcomeDetail(denied)).toBeNull();

  const failed = await sendClient({
    record: heldReasonRecord("dispatched"),
    extension: extension({ dispatch: dispatchFor("failure") }),
  }).client.lookup("synthetic-request");
  expect(resolvedOutcomeDetail(failed)).toBe("The target thread is archived.");

  const unknownDefault = await sendClient({
    record: heldReasonRecord("dispatched"),
    extension: extension({
      dispatch: dispatchFor("unknown", { reasonCode: "dispatch_outcome_unknown", message: null }),
    }),
  }).client.lookup("synthetic-request");
  expect(resolvedOutcomeDetail(unknownDefault)).toBeNull();
});
