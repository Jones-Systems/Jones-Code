/* oxlint-disable t3code/no-mock-soup-in-tests -- the native notification centre has no test build */
import * as Notifications from "expo-notifications";
import { AppState } from "react-native";
import { describe, expect, it, vi } from "vite-plus/test";

import { setAgentNotificationPathname } from "../../features/agent-awareness/notificationNavigation";
import { encodeThreadDeepLink } from "./navigation";

vi.mock("expo-notifications", () => ({
  getPresentedNotificationsAsync: vi.fn(),
  dismissNotificationAsync: vi.fn(async () => {}),
}));
vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: vi.fn(() => ({ remove: () => {} })) },
}));
vi.mock("../../features/agent-awareness/androidNotifications", () => ({
  setAndroidThreadOnScreen: () => {},
}));
vi.mock("../../lib/rootNavigation", () => ({ whenRootNavigationReady: () => {} }));
vi.mock("../../native/androidLaunchIntent", () => ({ consumeAndroidLaunchIntent: () => {} }));

describe("settlement thread deep links", () => {
  it("targets the entry's environment as well as its thread", () => {
    expect(encodeThreadDeepLink({ environmentId: "remote-a", threadId: "thread-1" })).toBe(
      "/threads/remote-a/thread-1",
    );
    expect(encodeThreadDeepLink({ environmentId: "remote-b", threadId: "thread-1" })).toBe(
      "/threads/remote-b/thread-1",
    );
  });

  it("keeps path delimiters, query fragments, percent signs and Unicode inside each ID", () => {
    const input = { environmentId: "remote/a?b#c", threadId: "日本語 /%" };
    const path = encodeThreadDeepLink(input);
    const segments = path.split("/");
    expect(segments).toHaveLength(4);
    expect(segments[1]).toBe("threads");
    expect(decodeURIComponent(segments[2]!)).toBe(input.environmentId);
    expect(decodeURIComponent(segments[3]!)).toBe(input.threadId);
    expect(path).not.toContain("?");
    expect(path).not.toContain("#");
  });
});

describe("alerts left on the lock screen", () => {
  const dismissed = () =>
    vi.mocked(Notifications.dismissNotificationAsync).mock.calls.map(([id]) => id);

  it("go once the app shows their thread, but not while it is in the background", async () => {
    vi.mocked(Notifications.getPresentedNotificationsAsync).mockResolvedValue(
      [
        ["asks", { environmentId: "studio", threadId: "one", deepLink: "/threads/studio/one" }],
        ["finished", { environmentId: "studio", threadId: "one", deepLink: "" }],
        ["other computer", { deepLink: "/threads/laptop/one" }],
        ["other app", null],
      ].map(([identifier, data]) => ({ request: { identifier, content: { data } } }) as never),
    );
    setAgentNotificationPathname("/threads/studio/one/files");
    await vi.waitFor(() => expect(dismissed()).toEqual(["asks", "finished"]));

    AppState.currentState = "background";
    setAgentNotificationPathname("/threads/laptop/one");
    await vi.dynamicImportSettled();
    expect(dismissed()).toHaveLength(2);
    AppState.currentState = "active";
    vi.mocked(AppState.addEventListener).mock.lastCall![1]("active");
    await vi.waitFor(() => expect(dismissed()).toEqual(["asks", "finished", "other computer"]));
  });
});
