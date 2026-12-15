import { describe, expect, it } from "vite-plus/test";

import {
  attentionPanelBounds,
  attentionPanelUrl,
  authorizePanelSender,
  parseFocusTarget,
  roleMayInvoke,
} from "./policy.ts";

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

describe("attentionPanelUrl", () => {
  it("puts the panel route in the hash of the app's address", () => {
    expect(attentionPanelUrl("t3code://app/")).toBe("t3code://app/#/jones-attention-panel");
    expect(attentionPanelUrl("http://localhost:5733/")).toBe(
      "http://localhost:5733/#/jones-attention-panel",
    );
  });

  it("replaces an existing hash", () => {
    expect(attentionPanelUrl("http://localhost:5733/#/somewhere")).toBe(
      "http://localhost:5733/#/jones-attention-panel",
    );
  });

  it("refuses an address that is not a URL or carries credentials", () => {
    expect(attentionPanelUrl("not a url")).toBeNull();
    expect(attentionPanelUrl("https://user:secret@example.com/")).toBeNull();
  });
});

describe("parseFocusTarget", () => {
  it("accepts two plain identifiers", () => {
    expect(parseFocusTarget({ environmentId: "env-1", threadId: "thread-9" })).toEqual({
      environmentId: "env-1",
      threadId: "thread-9",
    });
  });

  it("drops anything extra from the payload", () => {
    expect(
      parseFocusTarget({ environmentId: "e", threadId: "t", url: "file:///etc/passwd" }),
    ).toEqual({ environmentId: "e", threadId: "t" });
  });

  it("rejects missing, empty, non-string, oversized and control-character values", () => {
    expect(parseFocusTarget(null)).toBeNull();
    expect(parseFocusTarget("thread")).toBeNull();
    expect(parseFocusTarget({ environmentId: "e" })).toBeNull();
    expect(parseFocusTarget({ environmentId: "", threadId: "t" })).toBeNull();
    expect(parseFocusTarget({ environmentId: 1, threadId: "t" })).toBeNull();
    expect(parseFocusTarget({ environmentId: "e", threadId: "x".repeat(257) })).toBeNull();
    expect(parseFocusTarget({ environmentId: "e\n", threadId: "t" })).toBeNull();
  });
});

describe("authorizePanelSender", () => {
  const base = {
    destroyed: false,
    isMainFrame: true,
    mainWindowContentsId: 10,
    panelContentsId: 20,
  };

  it("recognises the main window and the panel by their contents", () => {
    expect(authorizePanelSender({ ...base, senderId: 10 })).toBe("main");
    expect(authorizePanelSender({ ...base, senderId: 20 })).toBe("panel");
  });

  it("answers no other window, a subframe, or a destroyed sender", () => {
    expect(authorizePanelSender({ ...base, senderId: 30 })).toBeNull();
    expect(authorizePanelSender({ ...base, senderId: 10, isMainFrame: false })).toBeNull();
    expect(authorizePanelSender({ ...base, senderId: 10, destroyed: true })).toBeNull();
  });

  it("does not match the panel before one exists", () => {
    expect(authorizePanelSender({ ...base, senderId: 20, panelContentsId: null })).toBeNull();
  });
});

describe("roleMayInvoke", () => {
  it("lets only the main window open or close the panel", () => {
    expect(roleMayInvoke("main", "open")).toBe(true);
    expect(roleMayInvoke("main", "close")).toBe(true);
    expect(roleMayInvoke("panel", "open")).toBe(false);
    expect(roleMayInvoke("panel", "close")).toBe(false);
  });

  it("lets both ask for a thread to be opened", () => {
    expect(roleMayInvoke("main", "focusMainThread")).toBe(true);
    expect(roleMayInvoke("panel", "focusMainThread")).toBe(true);
  });
});
