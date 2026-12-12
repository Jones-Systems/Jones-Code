import { describe, expect, it } from "vite-plus/test";

import { bottomOfPinnedRunOrderKey, pinOrderKeyBetween } from "./pinOrder.ts";

describe("bottomOfPinnedRunOrderKey", () => {
  it("returns a fresh key when there are no keys", () => {
    expect(bottomOfPinnedRunOrderKey([])).toBe("n");
  });

  it("ignores null and undefined entries", () => {
    expect(bottomOfPinnedRunOrderKey([null, undefined])).toBe("n");
    expect(bottomOfPinnedRunOrderKey([null, "m", undefined])).toBe("t");
  });

  it("sorts after a single key", () => {
    const key = bottomOfPinnedRunOrderKey(["m"]);
    expect(key).toBe("t");
    expect(key! > "m").toBe(true);
  });

  it("sorts after the largest key regardless of input order", () => {
    expect(bottomOfPinnedRunOrderKey(["t", "c", "m"])).toBe("x");
    expect(bottomOfPinnedRunOrderKey(["c", "m", "t"])).toBe("x");
    expect(bottomOfPinnedRunOrderKey(new Set(["g", "t"]))).toBe("x");
  });

  it("extends the largest key when it is the top of the alphabet", () => {
    expect(bottomOfPinnedRunOrderKey(["b", "z"])).toBe("zn");
    expect(pinOrderKeyBetween("z", null)).toBe("zn");
  });

  it("returns null when the largest key is corrupt", () => {
    expect(bottomOfPinnedRunOrderKey(["m", "za"])).toBeNull();
  });
});
