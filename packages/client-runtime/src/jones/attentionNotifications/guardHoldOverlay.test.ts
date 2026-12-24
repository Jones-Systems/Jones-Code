import { describe, expect, it } from "@effect/vitest";
import type { DestructiveGuardHold } from "@t3tools/contracts/jones/destructiveGuardHold";

import { applyGuardHoldOverlay, createGuardHoldOverlay } from "./guardHoldOverlay.ts";

const hold = (revision: number) =>
  ({ holdId: "hold-1", revision, items: [] }) as unknown as DestructiveGuardHold;

describe("createGuardHoldOverlay", () => {
  it("hides a settled hold until the inbox stops listing it", () => {
    const overlay = createGuardHoldOverlay();
    const shown = (revision: number) =>
      applyGuardHoldOverlay(overlay.snapshot(), "env:hold-1", hold(revision));
    overlay.settle("env:hold-1");
    expect(shown(1)).toBeNull();
    overlay.retain(new Set(["env:hold-1"]));
    expect(shown(1)).toBeNull();
    overlay.retain(new Set());
    // A hold with the same id that comes back later is shown again.
    expect(shown(1)).toEqual(hold(1));
  });

  it("shows a reloaded copy until the inbox delivers one at least as new", () => {
    const overlay = createGuardHoldOverlay();
    const shown = (revision: number) =>
      applyGuardHoldOverlay(overlay.snapshot(), "env:hold-1", hold(revision))?.revision;
    overlay.replace("env:hold-1", hold(3));
    expect(shown(2)).toBe(3);
    expect(shown(4)).toBe(4);
    // An older reload never replaces a newer one.
    overlay.replace("env:hold-1", hold(2));
    expect(shown(1)).toBe(3);
  });

  it("keeps one snapshot until something changes, and tells subscribers about each change", () => {
    const overlay = createGuardHoldOverlay();
    let calls = 0;
    const unsubscribe = overlay.subscribe(() => {
      calls += 1;
    });
    const initial = overlay.snapshot();
    overlay.retain(new Set());
    expect(overlay.snapshot()).toBe(initial);
    overlay.setResolving("env:hold-1", true);
    overlay.setResolving("env:hold-1", true);
    expect(overlay.snapshot().resolving.has("env:hold-1")).toBe(true);
    overlay.setResolving("env:hold-1", false);
    expect(overlay.snapshot().resolving.has("env:hold-1")).toBe(false);
    expect(calls).toBe(2);
    expect(initial.resolving.size).toBe(0);
    unsubscribe();
    overlay.settle("env:hold-1");
    expect(calls).toBe(2);
  });
});
