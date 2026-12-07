import { describe, expect, it } from "@effect/vitest";

import { createAttentionFocusScope } from "./attentionFocusScope.ts";

describe("attention focus scope", () => {
  it("gives the shortcuts to the inline panel until the user touches another", () => {
    const scope = createAttentionFocusScope();
    scope.register("dock", "dock");
    scope.register("inline", "inline");
    scope.register("popout", "popout");
    expect(scope.owns("inline")).toBe(true);
    expect(scope.owns("popout")).toBe(false);
    expect(scope.owns("dock")).toBe(false);
  });

  it("falls back from inline to pop-out to dock", () => {
    const scope = createAttentionFocusScope();
    const stopInline = scope.register("inline", "inline");
    scope.register("dock", "dock");
    const stopPopout = scope.register("popout", "popout");
    stopInline();
    expect(scope.owns("popout")).toBe(true);
    expect(scope.owns("dock")).toBe(false);
    stopPopout();
    expect(scope.owns("dock")).toBe(true);
  });

  it("hands the shortcuts to the panel the user focuses, and takes them back on blur", () => {
    const scope = createAttentionFocusScope();
    scope.register("inline", "inline");
    scope.register("dock", "dock");
    scope.activate("dock");
    expect(scope.owns("dock")).toBe(true);
    expect(scope.owns("inline")).toBe(false);
    scope.deactivate("dock");
    expect(scope.owns("inline")).toBe(true);
    expect(scope.owns("dock")).toBe(false);
  });

  it("never lets two panels own the shortcuts at once", () => {
    const scope = createAttentionFocusScope();
    for (const surface of ["inline", "dock", "popout"] as const) scope.register(surface, surface);
    const owners = (["inline", "dock", "popout"] as const).filter((id) => scope.owns(id));
    expect(owners).toHaveLength(1);
    scope.activate("popout");
    expect((["inline", "dock", "popout"] as const).filter((id) => scope.owns(id))).toEqual([
      "popout",
    ]);
  });

  it("breaks a tie between same-surface panels by registration order", () => {
    const scope = createAttentionFocusScope();
    scope.register("first", "dock");
    scope.register("second", "dock");
    expect(scope.owns("first")).toBe(true);
    expect(scope.owns("second")).toBe(false);
  });

  it("drops an unregistered panel's claim and ignores activation of unknown panels", () => {
    const scope = createAttentionFocusScope();
    scope.register("inline", "inline");
    const stopDock = scope.register("dock", "dock");
    scope.activate("dock");
    stopDock();
    expect(scope.owns("inline")).toBe(true);
    scope.activate("ghost");
    expect(scope.owns("inline")).toBe(true);
  });

  it("notifies subscribers when ownership may change", () => {
    const scope = createAttentionFocusScope();
    let calls = 0;
    const stop = scope.subscribe(() => (calls += 1));
    scope.register("inline", "inline");
    scope.register("dock", "dock");
    scope.activate("dock");
    scope.activate("dock");
    expect(calls).toBe(3);
    stop();
    scope.deactivate("dock");
    expect(calls).toBe(3);
  });
});
