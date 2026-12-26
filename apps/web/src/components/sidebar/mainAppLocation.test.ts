import { describe, expect, it } from "vite-plus/test";

import { isSidebarUtilityPage } from "./mainAppLocation";

describe("sidebar utility locations", () => {
  it("keeps sidebar utility pages out of main-app return history", () => {
    expect(isSidebarUtilityPage("/pull-requests")).toBe(true);
    expect(isSidebarUtilityPage("/work-queue")).toBe(true);
    expect(isSidebarUtilityPage("/requests")).toBe(true);
    expect(isSidebarUtilityPage("/install-status")).toBe(true);
    expect(isSidebarUtilityPage("/voice-review")).toBe(true);
    expect(isSidebarUtilityPage("/conversations")).toBe(false);
    expect(isSidebarUtilityPage("/")).toBe(false);
  });
});
