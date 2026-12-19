import { describe, expect, it } from "vite-plus/test";
import { rotationIsDue } from "./rotationPolicy.ts";

describe("Dispatcher rotation eligibility", () => {
  const age = 86_400_000;
  const evidence = { now: age, threadCreatedAt: 0, completedRun: true, usedTokens: null };

  it("requires a completed run even when both thresholds are met", () => {
    expect(rotationIsDue({ ...evidence, completedRun: false, usedTokens: 150_000 })).toBe(false);
  });

  it("compares both thresholds inclusively and permits age without token evidence", () => {
    expect(rotationIsDue(evidence)).toBe(true);
    expect(rotationIsDue({ ...evidence, now: age - 1, usedTokens: 99_999 })).toBe(false);
    expect(rotationIsDue({ ...evidence, now: age - 1, usedTokens: 100_000 })).toBe(true);
  });
});
