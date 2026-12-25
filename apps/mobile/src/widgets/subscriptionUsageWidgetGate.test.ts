import { describe, expect, it, vi } from "vite-plus/test";

import { WIDGET_REFRESH_INTERVAL } from "./subscriptionUsageSnapshot";
import {
  createWidgetPresenceTracker,
  installGatedSubscriptionUsageRefresh,
  resolveSubscriptionUsageWidgetInstalled,
} from "./subscriptionUsageWidgetGate";

const settle = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

function startRefresh(
  environments: ReadonlyArray<string>,
  isWidgetInstalled: () => Promise<boolean>,
) {
  const clock = { now: 1_000_000 };
  let active = true;
  const refreshed: string[] = [];
  const makeSource = () => {
    const listeners = new Set<() => void>();
    return {
      notify: () => {
        for (const listener of listeners) listener();
      },
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
  };
  const catalog = makeSource();
  const environment = makeSource();
  const appState = makeSource();
  const setActive = (next: boolean) => {
    active = next;
    appState.notify();
  };
  const tracker = createWidgetPresenceTracker(isWidgetInstalled);
  const dispose = installGatedSubscriptionUsageRefresh({
    isAppActive: () => active,
    isCatalogReady: () => true,
    getRefreshableEnvironments: () => environments,
    refreshEnvironment: async (id) => {
      refreshed.push(id);
    },
    subscribeCatalog: catalog.subscribe,
    subscribeEnvironments: environment.subscribe,
    subscribeAppState: appState.subscribe,
    widgetPresence: tracker,
    now: () => clock.now,
  });
  return { clock, refreshed, catalog, environment, setActive, tracker, dispose };
}

describe("resolveSubscriptionUsageWidgetInstalled", () => {
  it.each([
    { platform: "ios" as const },
    { platform: "android" as const },
    {
      platform: "ios" as const,
      checkIos: async () => {
        throw new Error("WidgetKit unavailable");
      },
    },
    {
      platform: "android" as const,
      checkAndroid: () => {
        throw new Error("AppWidgetManager unavailable");
      },
    },
  ])("falls back to true without a working installed-widget check", async (probe) => {
    const installed = resolveSubscriptionUsageWidgetInstalled({ hasExpoWidgets: true, ...probe });
    expect(await installed).toBe(true);
  });
});

describe("installGatedSubscriptionUsageRefresh", () => {
  it("skips provider refreshes and timers until a SubscriptionUsage widget is installed, then stops when removed", async () => {
    vi.useFakeTimers();
    try {
      let widgetInstalled = false;
      const { clock, refreshed, catalog, environment, setActive, tracker, dispose } = startRefresh(
        ["env-1", "env-2"],
        async () => widgetInstalled,
      );

      await Promise.resolve();
      expect(tracker.getSnapshot()).toBe(false);
      expect(refreshed).toEqual([]);

      // No timer polls or event-driven refreshes occur while no widget is installed.
      environment.notify();
      catalog.notify();
      clock.now += WIDGET_REFRESH_INTERVAL * 3;
      await vi.advanceTimersByTimeAsync(WIDGET_REFRESH_INTERVAL * 3);
      expect(refreshed).toEqual([]);

      // User backgrounds app, installs the widget, and returns to foreground.
      setActive(false);
      widgetInstalled = true;
      setActive(true);
      await settle();

      expect(tracker.getSnapshot()).toBe(true);
      expect(refreshed).toEqual(["env-1", "env-2"]);

      // While installed and active, the 5-minute interval refreshes quotas.
      clock.now += WIDGET_REFRESH_INTERVAL;
      await vi.advanceTimersByTimeAsync(WIDGET_REFRESH_INTERVAL);
      expect(refreshed).toEqual(["env-1", "env-2", "env-1", "env-2"]);

      // User backgrounds past the refresh interval, removes the widget, and resumes: no stale refresh fires.
      setActive(false);
      clock.now += WIDGET_REFRESH_INTERVAL;
      widgetInstalled = false;
      setActive(true);
      await settle();

      expect(tracker.getSnapshot()).toBe(false);
      expect(refreshed).toEqual(["env-1", "env-2", "env-1", "env-2"]);
      clock.now += WIDGET_REFRESH_INTERVAL * 2;
      await vi.advanceTimersByTimeAsync(WIDGET_REFRESH_INTERVAL * 2);
      expect(refreshed).toEqual(["env-1", "env-2", "env-1", "env-2"]);

      dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores stale out-of-order widget presence resolutions", async () => {
    let resolveFirst!: (value: boolean) => void;
    let resolveSecond!: (value: boolean) => void;
    let call = 0;
    const tracker = createWidgetPresenceTracker(
      () =>
        new Promise<boolean>((resolve) => {
          call += 1;
          if (call === 1) resolveFirst = resolve;
          else resolveSecond = resolve;
        }),
    );

    const first = tracker.refresh();
    const second = tracker.refresh();
    resolveSecond(false);
    await second;
    expect(tracker.getSnapshot()).toBe(false);

    resolveFirst(true);
    await first;
    expect(tracker.getSnapshot()).toBe(false);
  });

  it("suppresses catalog and environment refreshes while a foreground resume presence probe is pending", async () => {
    const pendingProbes: Array<(installed: boolean) => void> = [];
    const { clock, refreshed, catalog, environment, setActive, tracker, dispose } = startRefresh(
      ["env-1"],
      () => new Promise<boolean>((resolve) => void pendingProbes.push(resolve)),
    );

    // Startup probe confirms the widget is installed and triggers the initial refresh.
    expect(pendingProbes).toHaveLength(1);
    pendingProbes.shift()!(true);
    await settle();
    expect(tracker.getSnapshot()).toBe(true);
    expect(refreshed).toEqual(["env-1"]);

    // Background past the refresh interval, remove the widget, then resume.
    setActive(false);
    clock.now += WIDGET_REFRESH_INTERVAL;
    setActive(true);
    expect(pendingProbes).toHaveLength(1);
    // Snapshot is still stale `true` while the native probe is pending.
    expect(tracker.getSnapshot()).toBe(true);

    // Catalog and environment updates arriving before the probe settles must not fire a stale poll.
    catalog.notify();
    environment.notify();
    expect(refreshed).toEqual(["env-1"]);

    // Probe settles with `false`: no refresh fires.
    pendingProbes.shift()!(false);
    await settle();
    expect(tracker.getSnapshot()).toBe(false);
    expect(refreshed).toEqual(["env-1"]);

    // Background again, reinstall the widget, and resume: once probe resolves `true`, refresh runs.
    setActive(false);
    setActive(true);
    expect(pendingProbes).toHaveLength(1);
    environment.notify();
    expect(refreshed).toEqual(["env-1"]);

    pendingProbes.shift()!(true);
    await settle();
    expect(tracker.getSnapshot()).toBe(true);
    expect(refreshed).toEqual(["env-1", "env-1"]);

    dispose();
  });

  it("immediately refreshes quotas when widget presence transitions false -> true even within the cooldown window", async () => {
    let widgetInstalled = true;
    const { clock, refreshed, setActive, tracker, dispose } = startRefresh(
      ["env-1"],
      async () => widgetInstalled,
    );

    await settle();
    expect(refreshed).toEqual(["env-1"]);

    // User removes the widget and resumes within the 5-minute cooldown.
    clock.now += 60_000;
    setActive(false);
    widgetInstalled = false;
    setActive(true);
    await settle();
    expect(tracker.getSnapshot()).toBe(false);
    expect(refreshed).toEqual(["env-1"]);

    // User newly adds the widget back 1 minute later (still inside the 5-minute window).
    clock.now += 60_000;
    setActive(false);
    widgetInstalled = true;
    setActive(true);
    await settle();
    expect(tracker.getSnapshot()).toBe(true);
    expect(refreshed).toEqual(["env-1", "env-1"]);

    dispose();
  });
});
