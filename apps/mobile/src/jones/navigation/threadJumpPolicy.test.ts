import { describe, expect, it } from "vite-plus/test";

import { EMPTY_HARDWARE_KEYBOARD_COMMANDS, MOBILE_THREAD_JUMP_ENABLED } from "./threadJumpPolicy";

describe("mobile threadJumpPolicy", () => {
  it("disables mobile thread jump hardware keyboard shortcuts", () => {
    expect(MOBILE_THREAD_JUMP_ENABLED).toBe(false);
    expect(EMPTY_HARDWARE_KEYBOARD_COMMANDS).toEqual([]);
  });
});
