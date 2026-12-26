import type { PreviewStreamControl } from "@t3tools/client-runtime/preview/server-browser-stream";
import { expect, it, vi } from "vite-plus/test";
import { browserIdentity, resolveSessionState, type SessionInput } from "./sessionState";
import { createBrowserNavigation } from "./navigation";

const you: PreviewStreamControl = {
  controller: "you",
  canOperate: true,
  generation: 1,
  dialog: null,
};
const agent = { ...you, controller: "agent" } as const;
const base: SessionInput = {
  host: "Mini",
  stream: "fresh",
  control: you,
  privateSignIn: false,
  tunnelHost: null,
};

it.each([
  [{ stream: "disconnected", privateSignIn: true }, "Reconnecting to Mini…", "Reconnect"],
  [{ stream: "stale", privateSignIn: true }, "This picture may be out of date", "Reconnect"],
  [
    { privateSignIn: true, control: { ...you, phase: "releasing-input" } },
    "Private sign-in. Agents can't see this tab.",
    "End private sign-in",
  ],
  [
    { control: { ...you, phase: "releasing-input" } },
    "Handing back. Finishing your input…",
    "Keep control",
  ],
  [
    { control: { ...you, phase: "releasing-navigation" } },
    "Handing back. Waiting for the page…",
    "Keep control",
  ],
  [
    { control: { ...agent, phase: "disconnect-hold" } },
    "Connection dropped. Holding control…",
    "Resume control",
  ],
  [{}, "You have control", "Release control"],
  [
    { control: { ...you, controller: "another-viewer" } },
    "Another viewer has control",
    "Take control",
  ],
  [{ control: agent }, "Agent in control", "Take control"],
  [
    { stream: null, control: null, tunnelHost: "Mac mini" },
    "Agents on Mac mini can't see this tab",
    "Open on Mac mini",
  ],
  [{ control: { ...you, controller: "unclaimed" } }, "Watching", "Take control"],
  [{ control: { ...agent, canOperate: false } }, "Read-only", undefined],
] as const)("resolves %j in priority order", (overrides, status, label) => {
  const result = resolveSessionState({ ...base, ...overrides });
  expect(result.status).toBe(status);
  expect(result.label).toBe(label);
  expect(Boolean(result.reason)).toBe(status === "Another viewer has control");
});

it("uses the host's profile and engine even if the local profile catalog disagrees", () => {
  const snapshot = {
    threadId: "thread",
    tabId: "tab",
    navStatus: { _tag: "Idle" },
    canGoBack: false,
    canGoForward: false,
    profileId: "work",
    engineLabel: "Chromium",
    updatedAt: "2026-12-12",
  } as const;
  expect(
    browserIdentity({ ...snapshot, profileName: "Office", engine: "Chrome" }, [
      { id: "work", name: "Home" },
    ]),
  ).toEqual({ profile: "Office", engine: "Chrome" });
  expect(browserIdentity(snapshot, [])).toEqual({ profile: "work", engine: "Chromium" });
});

it.each([{ type: "reload" }, { type: "navigate", url: "http://localhost:3000" }] as const)(
  "takes control before %j and never retries on a later grant",
  async (input) => {
    const navigation = createBrowserNavigation();
    const send = vi.fn(() => true);
    const result = navigation.run(agent, send, input);
    expect(send.mock.calls).toEqual([[{ type: "takeControl" }]]);
    navigation.controlChanged(you);
    expect(await result).toBe(true);
    navigation.controlChanged(you);
    expect(send.mock.calls).toEqual([[{ type: "takeControl" }], [input]]);
    send.mockClear();
    const next = navigation.run(agent, send, input);
    navigation.controlChanged(null);
    navigation.controlChanged(you);
    expect(await next).toBe(false);
    expect(send.mock.calls).toEqual([[{ type: "takeControl" }]]);
  },
);

it("does not attempt to take the page from another viewer or operate a read-only stream", async () => {
  const navigation = createBrowserNavigation();
  const send = vi.fn(() => true);
  for (const control of [
    { ...agent, canOperate: false },
    { ...you, controller: "another-viewer" },
    null,
  ] as const) {
    expect(await navigation.run(control, send, { type: "reload" })).toBe(false);
  }
  expect(send).not.toHaveBeenCalled();
});
