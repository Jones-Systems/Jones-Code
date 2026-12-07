import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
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
  confirmed: false,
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

  it("clears working on normal completion", () => {
    expect(dispatcherNoticePresentation({ ...defaults, status: "running" })).toEqual({
      tile: "working",
      notification: null,
    });
    expect(dispatcherNoticePresentation(defaults)).toEqual({ tile: "clear", notification: null });
  });

  it("uses one lightweight sent notification when the route is confirmed", () => {
    expect(
      dispatcherNoticePresentation({
        ...defaults,
        routing: [{ kind: "routed", target: ref }],
        confirmed: true,
      }),
    ).toEqual({ tile: "clear", notification: "sent" });
  });

  it.each([
    [{ status: "failed" }, "failed"],
    [{ needsInput: true }, "needs-input"],
    [{ status: "interrupted" }, "stopped"],
    [{ routing: [{ kind: "held" }] }, "held"],
    [{ routing: [{ kind: "unknown" }], confirmed: true }, "unknown"],
    [{ retryUnconfirmed: true }, "unconfirmed"],
    [{ routingUnconfirmed: true }, "unconfirmed"],
  ] as const)("preserves an issue and its failure notification for %j", (updates, issue) => {
    expect(dispatcherNoticePresentation({ ...defaults, ...updates })).toEqual({
      tile: "issue",
      issue,
      notification: "failure",
    });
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
