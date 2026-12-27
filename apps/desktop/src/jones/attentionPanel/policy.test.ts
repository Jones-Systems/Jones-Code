import { describe, expect, it } from "vite-plus/test";

import { attentionPanelWindowOptions, isAttentionPanel } from "./manager.ts";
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

describe("attentionPanelWindowOptions", () => {
  const input = {
    platform: "darwin" as const,
    workArea: { x: 0, y: 0, width: 1600, height: 900 },
    backgroundColor: "#101010",
  };

  it("is a sandboxed always-on-top window kept out of the task bar", () => {
    const options = attentionPanelWindowOptions(input);
    expect(options).toMatchObject({
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      x: 1144,
      y: 16,
      width: 440,
      height: 600,
    });
    expect(options.webPreferences?.preload).toBeUndefined();
    expect(options.webPreferences).toMatchObject({
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
    });
  });

  it("is a non-activating panel on macOS only", () => {
    expect(attentionPanelWindowOptions(input).type).toBe("panel");
    expect(attentionPanelWindowOptions({ ...input, platform: "win32" }).type).toBeUndefined();
    expect(attentionPanelWindowOptions({ ...input, platform: "linux" }).type).toBeUndefined();
  });
});

it("applies panel traits only to a numbered attention child", () => {
  expect(isAttentionPanel("jones-attention:42")).toBe(true);
  expect(isAttentionPanel("jones-attention:")).toBe(false);
  expect(isAttentionPanel("jones-attention:42-extra")).toBe(false);
  expect(isAttentionPanel("jones-thread:42")).toBe(false);
});
