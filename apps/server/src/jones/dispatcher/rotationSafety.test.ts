import { describe, expect, it } from "vite-plus/test";
import { subagentBlocksRotation } from "./rotationSafety.ts";

describe("Dispatcher child completion guards", () => {
  it("requires both terminal execution and finished completion delivery", () => {
    expect(subagentBlocksRotation({ status: "completed" })).toBe(false);
    expect(subagentBlocksRotation({ status: "running" })).toBe(true);
    expect(
      subagentBlocksRotation({
        status: "completed",
        completionDelivery: { state: "pending", observedByRunId: null },
      }),
    ).toBe(true);
  });
});
