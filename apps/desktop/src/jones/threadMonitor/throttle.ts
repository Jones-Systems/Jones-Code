import { WINDOW_HIDDEN_STATE_CHANNEL } from "../../ipc/channels.ts";

export interface MonitorThrottleTarget {
  readonly mainFrame?: { readonly visibilityState: string; isDestroyed(): boolean };
  readonly send?: (channel: string, hidden: boolean) => void;
  readonly getBackgroundThrottling: () => boolean;
  readonly setBackgroundThrottling: (enabled: boolean) => void;
}
interface ThrottlePolicy {
  normal: boolean;
  visible: boolean;
}
const policies = new WeakMap<MonitorThrottleTarget, ThrottlePolicy>();

const toldHidden = new WeakSet<MonitorThrottleTarget>();

/** Chromium reports hidden pages as visible while any capture, pop-out or monitor holds a lease. */
function applyThrottle(target: MonitorThrottleTarget, enabled: boolean) {
  const visibility = () =>
    target.mainFrame?.isDestroyed() ? undefined : target.mainFrame?.visibilityState;
  if (!enabled && visibility() === "hidden") {
    toldHidden.add(target);
    target.send?.(WINDOW_HIDDEN_STATE_CHANNEL, true);
  }
  target.setBackgroundThrottling(enabled);
  if (enabled && toldHidden.delete(target) && visibility() === "visible") {
    target.send?.(WINDOW_HIDDEN_STATE_CHANNEL, false);
  }
}

/** Shared native writers retain their intended policy while the visible monitor holds its lease. */
export function setMonitorAwareBackgroundThrottling(
  target: MonitorThrottleTarget,
  enabled: boolean,
): void {
  const policy = policies.get(target);
  if (!policy) {
    applyThrottle(target, enabled);
    return;
  }
  policy.normal = enabled;
  applyThrottle(target, policy.visible ? false : enabled);
}

export function monitorThrottleLease(target: MonitorThrottleTarget) {
  if (policies.has(target)) throw new Error("Publisher throttle already belongs to a monitor host");
  const policy: ThrottlePolicy = { normal: target.getBackgroundThrottling(), visible: false };
  policies.set(target, policy);
  return {
    visible: (visible: boolean) => {
      if (visible && !policy.visible) policy.normal = target.getBackgroundThrottling();
      policy.visible = visible;
      applyThrottle(target, visible ? false : policy.normal);
    },
    normal: (enabled: boolean) => setMonitorAwareBackgroundThrottling(target, enabled),
    dispose: () => {
      policies.delete(target);
      applyThrottle(target, policy.normal);
    },
  };
}
