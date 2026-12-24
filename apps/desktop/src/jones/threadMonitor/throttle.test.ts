import { describe, expect, it } from "vite-plus/test";
import { holdBackgroundThrottlingOff } from "../../window/backgroundThrottling.ts";
import { monitorThrottleLease, setMonitorAwareBackgroundThrottling } from "./throttle.ts";

describe("visible monitor publisher throttle lease", () => {
  it("preserves first-reveal and preview policy changes without throttling a visible publisher", () => {
    let actual = false;
    const target = {
      getBackgroundThrottling: () => actual,
      setBackgroundThrottling: (enabled: boolean) => {
        actual = enabled;
      },
    };
    const lease = monitorThrottleLease(target);
    lease.visible(true);
    lease.normal(true);
    expect(actual).toBe(false);
    setMonitorAwareBackgroundThrottling(target, true);
    expect(actual).toBe(false);
    lease.visible(false);
    expect(actual).toBe(true);
    setMonitorAwareBackgroundThrottling(target, false);
    lease.visible(true);
    lease.visible(false);
    expect(actual).toBe(false);
    lease.dispose();
    setMonitorAwareBackgroundThrottling(target, true);
    expect(actual).toBe(true);
  });

  it("keeps a visible publisher unthrottled when preview frame capture releases its hold", () => {
    let actual = true;
    const publisher = {
      getBackgroundThrottling: () => actual,
      setBackgroundThrottling: (enabled: boolean) => {
        actual = enabled;
      },
    };
    const lease = monitorThrottleLease(publisher);
    lease.visible(true);
    const contents = publisher as unknown as Parameters<typeof holdBackgroundThrottlingOff>[0];
    holdBackgroundThrottlingOff(contents, "frame-capture", true);
    expect(actual).toBe(false);
    holdBackgroundThrottlingOff(contents, "frame-capture", false);
    expect(actual).toBe(false);
    lease.visible(false);
    expect(actual).toBe(true);
    lease.dispose();
  });
});
