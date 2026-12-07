import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  AttentionInboxInput,
  AttentionInboxItem,
  AttentionInboxToolApprovalItem,
} from "./attentionInbox.ts";
import { JonesFeedbackPayloadV1 } from "./externalRequests.ts";
import { IngressChannel, IngressProvenance } from "./ingressProvenance.ts";

const decodeFeedback = Schema.decodeUnknownSync(JonesFeedbackPayloadV1, {
  onExcessProperty: "error",
});
const decodeInboxInput = Schema.decodeUnknownSync(AttentionInboxInput);
const decodeInboxItem = Schema.decodeUnknownSync(AttentionInboxItem);
const decodeToolApproval = Schema.decodeUnknownSync(AttentionInboxToolApprovalItem);
const decodeIngress = Schema.decodeUnknownSync(IngressProvenance);
const isIngressChannel = Schema.is(IngressChannel);

const feedback = {
  schema: "jones-feedback/1",
  submissionId: "submission",
  receivedAt: "2026-12-07T10:00:00.000Z",
  linkLabel: "Feedback",
  origin: "https://example.test",
  category: "bug",
  note: "The page is blank.",
  reporterName: "Visitor",
  pagePath: "/",
  pageTitle: "Home",
  target: null,
  context: { viewport: { width: 400 } },
  client: { userAgent: "test" },
};

describe("External Requests wire schemas", () => {
  it("decodes version 1 and rejects an unknown version, field or malformed origin", () => {
    expect(decodeFeedback(feedback)).toEqual(feedback);
    expect(() => decodeFeedback({ ...feedback, schema: "jones-feedback/2" })).toThrow();
    expect(() => decodeFeedback({ ...feedback, threadId: "visitor-picked" })).toThrow();
    expect(() => decodeFeedback({ ...feedback, origin: "https://example.test/path" })).toThrow();
    expect(() => decodeFeedback({ ...feedback, receivedAt: "today" })).toThrow();
  });

  it("keeps old inbox calls, tool approvals and persisted ingress decodable", () => {
    expect(decodeInboxInput({})).toEqual({});
    expect(decodeInboxInput({ acceptKinds: ["external_request"] })).toEqual({
      acceptKinds: ["external_request"],
    });
    const approval = {
      environmentId: "env",
      itemId: "a",
      threadId: "thread",
      threadTitle: "Dispatcher",
      projectId: "project",
      createdAt: feedback.receivedAt,
      kind: "tool_approval",
      requestId: "p",
      requestKind: "command",
      summary: "Approve",
    };
    expect(decodeInboxItem(approval)).toEqual(approval);
    expect(decodeToolApproval({ ...approval, externalTainted: true }).externalTainted).toBe(true);
    const ingress = {
      channel: "unattested",
      trustTier: "unattested",
      originLabel: "External · Intake",
    };
    expect(decodeIngress(ingress)).toEqual(ingress);
    expect(decodeIngress({ ...ingress, externalRequestId: "req" }).externalRequestId).toBe("req");
    expect(isIngressChannel("external_request")).toBe(false);
  });
});
