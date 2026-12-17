import { describe, expect, it } from "vite-plus/test";

import { resolveSendAndAdvanceTarget } from "./sendAndAdvance";

const never = () => null;
const all = () => true;

describe("resolveSendAndAdvanceTarget", () => {
  it("goes to the next row in the order the sidebar lists", () => {
    expect(
      resolveSendAndAdvanceTarget({
        currentKey: "b",
        traversalKeys: ["a", "b", "c", "d"],
        hiddenNeighbor: never,
        isCandidate: all,
      }),
    ).toBe("c");
  });

  it("skips drafts and rows that are settled, snoozed, or gone", () => {
    const candidates = new Set(["e"]);
    expect(
      resolveSendAndAdvanceTarget({
        currentKey: "a",
        traversalKeys: ["draft:1", "a", "draft:2", "b", "c", "e"],
        hiddenNeighbor: never,
        isCandidate: (key) => candidates.has(key),
      }),
    ).toBe("e");
  });

  it("stops at the end of the list instead of wrapping to the top", () => {
    expect(
      resolveSendAndAdvanceTarget({
        currentKey: "c",
        traversalKeys: ["a", "b", "c"],
        hiddenNeighbor: never,
        isCandidate: all,
      }),
    ).toBeNull();
    expect(
      resolveSendAndAdvanceTarget({
        currentKey: "c",
        traversalKeys: ["a", "b", "c", "d"],
        hiddenNeighbor: never,
        isCandidate: (key) => key !== "d",
      }),
    ).toBeNull();
  });

  it("does not look at rows above the sending thread", () => {
    expect(
      resolveSendAndAdvanceTarget({
        currentKey: "b",
        traversalKeys: ["a", "b"],
        hiddenNeighbor: never,
        isCandidate: all,
      }),
    ).toBeNull();
  });

  it("follows the neighbor traversal finds when a filter or hidden group removed the sending row", () => {
    expect(
      resolveSendAndAdvanceTarget({
        currentKey: "hidden",
        traversalKeys: ["a", "b", "c"],
        hiddenNeighbor: () => "b",
        isCandidate: all,
      }),
    ).toBe("b");
  });

  it("goes nowhere when the removed row has no listed neighbor or its neighbor is not a candidate", () => {
    expect(
      resolveSendAndAdvanceTarget({
        currentKey: "hidden",
        traversalKeys: ["a", "b"],
        hiddenNeighbor: never,
        isCandidate: all,
      }),
    ).toBeNull();
    expect(
      resolveSendAndAdvanceTarget({
        currentKey: "hidden",
        traversalKeys: ["a", "b"],
        hiddenNeighbor: () => "b",
        isCandidate: (key) => key !== "b",
      }),
    ).toBeNull();
  });
});
