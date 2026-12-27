import { describe, expect, it } from "vite-plus/test";

import { attentionPanelBounds } from "./policy.ts";

describe("attentionPanelBounds", () => {
  it("sits at the top right of the work area with a margin", () => {
    expect(attentionPanelBounds({ x: 0, y: 24, width: 1920, height: 1056 })).toEqual({
      x: 1920 - 440 - 16,
      y: 24 + 16,
      width: 440,
      height: 600,
    });
  });

  it("offsets by the work area's own origin, as on a second display", () => {
    const bounds = attentionPanelBounds({ x: 1920, y: 0, width: 1280, height: 800 });
    expect(bounds.x).toBe(1920 + 1280 - 440 - 16);
    expect(bounds.y).toBe(16);
  });

  it("shrinks to fit a small display but never below the minimum", () => {
    const small = attentionPanelBounds({ x: 0, y: 0, width: 600, height: 500 });
    expect(small.width).toBe(440);
    expect(small.height).toBe(468);
    const tiny = attentionPanelBounds({ x: 0, y: 0, width: 300, height: 200 });
    expect(tiny.width).toBe(360);
    expect(tiny.height).toBe(220);
    expect(tiny.x).toBeGreaterThanOrEqual(0);
  });
});
