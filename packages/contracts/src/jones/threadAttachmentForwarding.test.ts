import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { OrchestratorMcpThreadSendInput } from "../orchestratorMcp.ts";

const decode = Schema.decodeUnknownSync(OrchestratorMcpThreadSendInput);
const textOnly = { threadId: "target", message: "Check screenshot", clientRequestId: "send-1" };
const reference = {
  sourceThreadId: "dispatcher",
  sourceMessageId: "message",
  attachmentId: "image",
};

it("continues decoding text-only SENDs and binds references alongside result and incarnation options", () => {
  expect(decode(textOnly).forwardedAttachments).toBeUndefined();
  const input = {
    ...textOnly,
    awaitResult: true,
    expectedThreadCreatedAt: "2026-12-03T12:34:00.000Z",
    forwardedAttachments: [reference],
  };
  expect(decode(input)).toMatchObject(input);
});

it("rejects empty, oversized, or invalid forwarded attachment arrays", () => {
  for (const forwardedAttachments of [
    [],
    Array.from({ length: 9 }, () => reference),
    [{ ...reference, attachmentId: "../image.png" }],
    [{ sourceThreadId: "dispatcher", attachmentId: "image" }],
  ]) {
    expect(() => decode({ ...textOnly, forwardedAttachments })).toThrow();
  }
});
