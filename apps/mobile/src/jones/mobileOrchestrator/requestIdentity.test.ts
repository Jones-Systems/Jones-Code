import { mobileDispatcherRequestPrefix } from "@t3tools/client-runtime/jones/dispatcher";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import type { DispatcherRecovery } from "./dispatcherFailure";
import { orchestratorRequest } from "./draft";
import { originalRequestText, requestIdentityKey, resolveRequestIdentity } from "./requestIdentity";

const dispatcher = {
  environmentId: EnvironmentId.make("vps"),
  threadId: ThreadId.make("dispatcher"),
};
const scope = {
  ...dispatcher,
  requestId: "req-first",
  sourceMessageId: MessageId.make("original"),
};
const body = "\n   Review build outputs  \n\n  Keep the layout.\n\n";
const request = {
  id: scope.sourceMessageId,
  threadId: scope.threadId,
  role: "user",
  createdBy: "user",
  creationSource: "mobile",
  text: orchestratorRequest(body, scope.requestId),
  attachments: [],
} as const;
const retained: DispatcherRecovery = {
  ...dispatcher,
  messageId: request.id,
  routingRequestId: scope.requestId,
  text: body,
  attachmentNames: [],
};

describe("durable Orchestrator request identity", () => {
  it("isolates the same request ID by environment and thread even if message IDs also match", () => {
    const evidence = { ...dispatcher, messages: [request], recoveries: [retained] };
    const same = resolveRequestIdentity(scope, evidence);
    const moved = [
      { ...scope, environmentId: "laptop" },
      { ...scope, threadId: "other-dispatcher" },
    ];
    expect(new Set([scope, ...moved].map(requestIdentityKey)).size).toBe(3);
    expect(same.availability).toBe("resolved");
    for (const foreign of moved) {
      expect(resolveRequestIdentity(foreign, evidence).availability).toBe("unavailable");
    }
  });

  it("distinguishes simultaneous identical subjects regardless of projection order", () => {
    const other = {
      ...scope,
      requestId: "req-second",
      sourceMessageId: MessageId.make("other"),
    };
    const retry = {
      ...request,
      id: other.sourceMessageId,
      text: orchestratorRequest(body, other.requestId),
    };
    const a = resolveRequestIdentity(scope, { ...dispatcher, messages: [retry, request] });
    const b = resolveRequestIdentity(other, { ...dispatcher, messages: [request, retry] });
    expect(a.shortTitle).toBe(b.shortTitle);
    expect(a.token).toMatch(/^#[A-F0-9]{4}$/);
    expect(a.token).not.toBe(b.token);
    expect(a.key).not.toBe(b.key);
    expect(resolveRequestIdentity(scope, { ...dispatcher, messages: [request, retry] })).toEqual(a);
  });

  it("strips nested legacy and current wrappers while returning exact owner whitespace", () => {
    const legacy = orchestratorRequest(body, "legacy");
    const identity = resolveRequestIdentity(scope, {
      ...dispatcher,
      messages: [
        {
          ...request,
          text: orchestratorRequest(legacy, scope.requestId, undefined, undefined, "short"),
        },
      ],
    });
    expect(identity).toMatchObject({
      availability: "resolved",
      shortTitle: "Review build outputs",
      text: body,
    });
    expect(originalRequestText(identity)).toBe(body);
  });

  it("accepts matching steered and retry bodies but rejects disagreements regardless of order", () => {
    const retry = { ...request, id: MessageId.make("retry") };
    for (const sourceMessageId of [request.id, retry.id]) {
      const identity = resolveRequestIdentity(
        { ...scope, sourceMessageId },
        { ...dispatcher, messages: [retry, request] },
      );
      expect(identity).toMatchObject({ availability: "resolved", text: body });
    }
    const conflicting = { ...retry, text: orchestratorRequest("Changed", scope.requestId) };
    for (const messages of [
      [request, conflicting],
      [conflicting, request],
    ]) {
      expect(resolveRequestIdentity(scope, { ...dispatcher, messages }).availability).toBe(
        "unavailable",
      );
    }
  });

  it("requires exact recovery or retry lineage when the anchored message is out of the window", () => {
    const retry = { ...request, id: MessageId.make("retry") };
    expect(resolveRequestIdentity(scope, { ...dispatcher, messages: [retry] }).availability).toBe(
      "unavailable",
    );
    expect(resolveRequestIdentity(scope, { ...dispatcher, recoveries: [retained] })).toMatchObject({
      text: body,
    });
    expect(
      resolveRequestIdentity(
        { ...scope, sourceMessageId: retry.id },
        {
          ...dispatcher,
          messages: [request],
          recoveries: [
            {
              ...retained,
              retry: { ...dispatcher, messageId: retry.id, routingRequestId: scope.requestId },
            },
          ],
        },
      ),
    ).toMatchObject({ text: body });
    expect(
      resolveRequestIdentity(scope, {
        ...dispatcher,
        messages: [{ ...retry, text: orchestratorRequest("Conflict", scope.requestId) }],
        recoveries: [retained],
      }).availability,
    ).toBe("unavailable");
  });

  it("retains verified attachment metadata and distinguishes an empty message from missing data", () => {
    const attachments = [
      { id: "diagram", name: "diagram.png", type: "image", mimeType: "image/png", sizeBytes: 20 },
    ];
    const imageOnly = {
      ...request,
      text: orchestratorRequest("", scope.requestId),
      attachments,
    };
    const identity = resolveRequestIdentity(scope, { ...dispatcher, messages: [imageOnly] });
    expect(identity).toMatchObject({
      availability: "attachments_only",
      attachments,
      shortTitle: "Attachments",
    });
    expect(originalRequestText(identity)).toBe("Attachments without a message.");
    expect(
      originalRequestText(
        resolveRequestIdentity(scope, {
          ...dispatcher,
          messages: [{ ...imageOnly, attachments: [] }],
        }),
      ),
    ).toBe("Original request unavailable.");
  });

  it.each([
    undefined,
    { ...dispatcher, recoveries: [{ ...retained, dismissed: true as const }] },
    { ...dispatcher, messages: [{ ...request, text: "Stripped" }], recoveries: [retained] },
    {
      ...dispatcher,
      messages: [{ ...request, text: orchestratorRequest("Different request", "another") }],
      recoveries: [retained],
    },
    {
      ...dispatcher,
      messages: [{ ...request, createdBy: "agent" as const }],
      recoveries: [retained],
    },
    {
      ...dispatcher,
      messages: [
        {
          ...request,
          text: orchestratorRequest(`${mobileDispatcherRequestPrefix}broken`, scope.requestId),
        },
      ],
    },
  ])("withholds missing, stripped, or unverified originals (%#)", (evidence) => {
    const identity = resolveRequestIdentity(scope, evidence);
    expect(identity).toMatchObject({ availability: "unavailable", shortTitle: "Original request" });
    expect(originalRequestText(identity)).toBe("Original request unavailable.");
  });

  it("keeps every accent distinguishable against the default dark card and screen", () => {
    const luminance = (color: string) => {
      const channels = color.slice(1).match(/../g) ?? [];
      return channels.reduce((sum, part, index) => {
        const channel = Number.parseInt(part, 16) / 255;
        const linear = channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
        return sum + linear * [0.2126, 0.7152, 0.0722][index]!;
      }, 0);
    };
    const accents = new Set(
      Array.from(
        { length: 50 },
        (_, index) => resolveRequestIdentity({ ...scope, requestId: `request-${index}` }).accent,
      ),
    );
    expect(accents.size).toBe(6);
    for (const accent of accents) {
      expect((luminance(accent) + 0.05) / (luminance("#1a1b1b") + 0.05)).toBeGreaterThan(3);
    }
  });
});
