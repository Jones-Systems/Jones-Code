import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import type { DispatcherRecovery } from "./dispatcherFailure";
import {
  dismissDispatcherNotice,
  dispatcherNoticePresentation,
  isDispatcherNoticeDismissed,
  latestDispatcherRecoveries,
  readDispatcherNoticeDismissals,
} from "./dispatcherNoticePresentation";

const ref = { environmentId: EnvironmentId.make("vps"), threadId: ThreadId.make("dispatcher") };
const first: DispatcherRecovery = {
  ...ref,
  routingRequestId: "request",
  messageId: MessageId.make("initial-message"),
  text: "Route the original request",
  attachmentNames: [],
};
const defaults = {
  failed: false,
  needsInput: false,
  routing: [],
  status: "completed",
} as const;

describe("dispatcher notice presentation", () => {
  it("uses the latest attempt per dispatcher environment, thread and request", () => {
    const retry = { ...first, messageId: MessageId.make("retry-message") };
    const adjacent = { ...first, routingRequestId: "request-next" };
    const otherEnvironment = { ...first, environmentId: EnvironmentId.make("mini") };
    const otherThread = { ...first, threadId: ThreadId.make("other-dispatcher") };
    expect(
      latestDispatcherRecoveries([
        { ...first, dismissed: true },
        adjacent,
        otherEnvironment,
        otherThread,
        retry,
      ]),
    ).toEqual([retry, adjacent, otherEnvironment, otherThread]);
  });

  it("keeps the first attempt's receipt when a request was sent again", () => {
    const failed = { ...first, sentAgain: true as const };
    const again = { ...first, messageId: MessageId.make("dispatcher-retry:run") };
    expect(latestDispatcherRecoveries([failed, again])).toEqual([failed, again]);
  });

  it("clears working on normal completion", () => {
    expect(dispatcherNoticePresentation({ ...defaults, status: "running" })).toEqual({
      tile: "working",
    });
    expect(dispatcherNoticePresentation(defaults)).toEqual({ tile: "clear" });
  });

  it("stays quiet when the route is confirmed", () => {
    expect(
      dispatcherNoticePresentation({
        ...defaults,
        routing: [{ kind: "routed", target: ref }],
      }),
    ).toEqual({ tile: "clear" });
  });

  it.each([
    [{ status: "failed" }, "failed"],
    [{ needsInput: true }, "needs-input"],
    [{ status: "interrupted" }, "stopped"],
    [{ routing: [{ kind: "held" }] }, "held"],
    [{ routing: [{ kind: "unknown" }] }, "unknown"],
    [{ retryUnconfirmed: true }, "unconfirmed"],
    [{ routingUnconfirmed: true }, "unconfirmed"],
  ] as const)("preserves the actionable issue for %j", (updates, issue) => {
    expect(dispatcherNoticePresentation({ ...defaults, ...updates })).toEqual({
      tile: "issue",
      issue,
    });
  });

  it("keeps a dismissed issue hidden on replay without hiding a retry or a new issue", () => {
    const notice = {
      ...ref,
      requestId: first.routingRequestId,
      messageId: first.messageId,
      issue: "failed",
      kind: "failure",
    } as const;
    const restored = readDispatcherNoticeDismissals(JSON.parse(JSON.stringify([notice, notice])))!;
    expect(restored).toEqual([notice]);
    expect(isDispatcherNoticeDismissed(restored, notice)).toBe(true);
    expect(isDispatcherNoticeDismissed(restored, { ...notice, messageId: "retry" })).toBe(false);
    expect(isDispatcherNoticeDismissed(restored, { ...notice, issue: "needs-input" })).toBe(false);
    expect(
      isDispatcherNoticeDismissed(
        [{ ...ref, requestId: first.routingRequestId, kind: "failure" }],
        notice,
      ),
    ).toBe(true);
  });

  it("coalesces repeat events by scoped request and kind after persistence", () => {
    const notice = { ...ref, requestId: "request", kind: "failure" } as const;
    const dismissals = dismissDispatcherNotice([], notice);
    expect(dismissDispatcherNotice(dismissals, { ...notice })).toBe(dismissals);
    const restored = readDispatcherNoticeDismissals([notice, notice, { ...notice, kind: "bad" }])!;
    expect(restored).toEqual([notice]);
    expect(isDispatcherNoticeDismissed(restored, notice)).toBe(true);
    expect(isDispatcherNoticeDismissed(restored, { ...notice, kind: "sent" })).toBe(false);
    expect(isDispatcherNoticeDismissed(restored, { ...notice, kind: "answer" })).toBe(false);
    expect(isDispatcherNoticeDismissed(restored, { ...notice, requestId: "request-next" })).toBe(
      false,
    );
    expect(isDispatcherNoticeDismissed(restored, { ...notice, environmentId: "mini" })).toBe(false);
    expect(isDispatcherNoticeDismissed(restored, { ...notice, threadId: "another" })).toBe(false);
    expect(dispatcherNoticePresentation({ ...defaults, failed: true }).tile).toBe("issue");
  });
});
