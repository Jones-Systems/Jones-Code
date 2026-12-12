import { describe, expect, it } from "vite-plus/test";

import {
  composerKeyboardLift,
  openOrchestratorAttachments,
  orchestratorEditorHeight,
  restingFooterClearance,
} from "./composeLayout";

describe("Orchestrator compose layout", () => {
  it("lifts the composer only by the keyboard's height above the rows it covers", () => {
    expect(composerKeyboardLift(0, 240)).toBe(0);
    expect(composerKeyboardLift(336, 240)).toBe(96);
    // A keyboard shorter than the options and view picker leaves the composer where it rests.
    expect(composerKeyboardLift(180, 240)).toBe(0);
  });

  it("keeps the view picker at its resting clearance while the keyboard is up", () => {
    expect(
      restingFooterClearance({ clearance: undefined, keyboardHeight: 336, resting: 114 }),
    ).toBe(16);
    expect(restingFooterClearance({ clearance: 114, keyboardHeight: 0, resting: null })).toBe(114);
    // The workspace clearance follows the keyboard; the picker must not float above it.
    expect(restingFooterClearance({ clearance: 416, keyboardHeight: 336, resting: 114 })).toBe(114);
    expect(restingFooterClearance({ clearance: 416, keyboardHeight: 336, resting: null })).toBe(80);
    expect(restingFooterClearance({ clearance: 16, keyboardHeight: 336, resting: null })).toBe(16);
  });

  it("grows from half height with measured lines and caps before pushing the header off screen", () => {
    expect(orchestratorEditorHeight(844, false, 0)).toBe(80);
    expect(orchestratorEditorHeight(844, false, 81.5)).toBe(98);
    expect(orchestratorEditorHeight(667, false, 0)).toBe(56);
    expect(orchestratorEditorHeight(667, true, 0)).toBe(44);
    expect(orchestratorEditorHeight(667, false, 200)).toBe(112);
    expect(orchestratorEditorHeight(667, true, 200)).toBe(80);
    expect(orchestratorEditorHeight(844, true, 200)).toBe(160);
  });

  it("hides attachments a staged request has taken", () => {
    const attachments = [{ id: "sent" }, { id: "next" }];
    expect(openOrchestratorAttachments(attachments, undefined)).toBe(attachments);
    expect(openOrchestratorAttachments(attachments, [])).toBe(attachments);
    expect(openOrchestratorAttachments(attachments, ["sent"])).toEqual([{ id: "next" }]);
  });
});
