import { describe, expect, it } from "vite-plus/test";

import { agentMessageHeaderLinksTo } from "./header";

const text =
  "**T3M** · From [Release lead](t3-thread://v1/thread-1) · Sent: 12/03 19:08:43\n\nReview finished.";

describe("agentMessageHeaderLinksTo", () => {
  it("finds the sender's link in the header", () => {
    expect(agentMessageHeaderLinksTo(text, "thread-1")).toBe(true);
  });

  it("ignores another thread, a header without a link, and a link in the body", () => {
    expect(agentMessageHeaderLinksTo(text, "thread-10")).toBe(false);
    expect(
      agentMessageHeaderLinksTo("**T3M** · From Remote · Sent: 12/03 19:08:43\n\nHi", "thread-1"),
    ).toBe(false);
    expect(agentMessageHeaderLinksTo("Hi\n[Lead](t3-thread://v1/thread-1)", "thread-1")).toBe(
      false,
    );
  });
});
