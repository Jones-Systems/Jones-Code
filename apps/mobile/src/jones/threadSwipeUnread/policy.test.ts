import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";

import { completedAt, readThread } from "./fixture";
import { canMarkThreadUnread, createMarkUnreadCommit } from "./policy";
import { shouldCommitLeadingSwipe } from "./release";

function setup() {
  const commit = createMarkUnreadCommit();
  const target = { environmentId: readThread.environmentId, threadId: readThread.id };
  const { promise, resolve } = Promise.withResolvers<void>();
  const dispatch = vi.fn(() => promise);
  const live = { thread: readThread, canOperate: true };
  const input = { target, currentTarget: target, readLive: () => live, dispatch };
  return { commit, dispatch, input, live, resolve };
}

describe("mark unread policy", () => {
  it("admits operable completed threads and rejects non-markable runs", () => {
    expect(canMarkThreadUnread(readThread, true)).toBe(true);
    expect(canMarkThreadUnread(readThread, false)).toBe(false);
    expect(canMarkThreadUnread({ ...readThread, archivedAt: completedAt }, true)).toBe(false);
    expect(canMarkThreadUnread({ ...readThread, latestRun: null }, true)).toBe(false);
    const run = readThread.latestRun!;
    for (const status of ["cancelled", "interrupted"] as const) {
      expect(canMarkThreadUnread({ ...readThread, latestRun: { ...run, status } }, true)).toBe(
        false,
      );
    }
    expect(
      canMarkThreadUnread({ ...readThread, latestRun: { ...run, completedAt: null } }, true),
    ).toBe(false);
  });

  it("uses live permission, runtime and unseen state at commit", () => {
    const { commit, dispatch, input, live } = setup();
    live.canOperate = false;
    expect(commit(input)).toBe(false);
    live.canOperate = true;
    live.thread = {
      ...readThread,
      runtime: {
        status: "running",
        activeRunId: null,
        providerInstanceId: readThread.modelSelection.instanceId,
        providerName: "Codex",
        lastError: null,
        updatedAt: completedAt,
      },
    };
    expect(commit(input)).toBe(false);
    live.thread = { ...readThread, lastVisitedAt: "2026-12-06T17:59:00.000Z" };
    expect(commit(input)).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
    live.thread = readThread;
    expect(commit(input)).toBe(true);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(input.target);
  });

  it("rejects recycled rows, unmounted rows and a mismatched live thread", () => {
    const { commit, dispatch, input, live } = setup();
    expect(commit({ ...input, currentTarget: { ...input.target } })).toBe(false);
    expect(commit({ ...input, currentTarget: null })).toBe(false);
    live.thread = { ...readThread, id: ThreadId.make("other-thread") };
    expect(commit(input)).toBe(false);
    live.thread = { ...readThread, environmentId: EnvironmentId.make("other-env") };
    expect(commit(input)).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("deduplicates across row instances and scopes pending mutations to the environment", async () => {
    const { commit, dispatch, input, live, resolve } = setup();
    expect(commit(input)).toBe(true);
    const sameThreadMenuTarget = { ...input.target };
    expect(
      commit({ ...input, target: sameThreadMenuTarget, currentTarget: sameThreadMenuTarget }),
    ).toBe(false);

    const environmentId = EnvironmentId.make("other-env");
    const remote = { ...input.target, environmentId };
    live.thread = { ...readThread, environmentId };
    expect(commit({ ...input, target: remote, currentTarget: remote })).toBe(true);
    expect(dispatch.mock.calls).toHaveLength(2);

    resolve();
    await Promise.resolve();
    live.thread = { ...readThread, lastVisitedAt: "2026-12-06T17:59:00.000Z" };
    expect(commit(input)).toBe(false);
    live.thread = readThread;
    expect(commit(input)).toBe(true);
  });

  it("releases the pending guard when the transport rejects a mutation", async () => {
    const { commit, dispatch, input } = setup();
    dispatch.mockRejectedValueOnce(new Error("transport disconnected"));
    expect(commit(input)).toBe(true);
    expect(commit(input)).toBe(false);
    await Promise.resolve();
    expect(commit(input)).toBe(true);
    expect(dispatch).toHaveBeenCalledTimes(2);
  });
});

describe("leading swipe release", () => {
  it.each([
    { canceled: false, dx: 112, dy: 12, width: 390, accepted: true },
    { canceled: false, dx: 72, dy: 0, width: 200, accepted: true },
    { canceled: false, dx: 111, dy: 0, width: 390, accepted: false },
    { canceled: true, dx: 170, dy: 0, width: 390, accepted: false },
    { canceled: false, dx: -170, dy: 0, width: 390, accepted: false },
    { canceled: false, dx: 170, dy: -90, width: 390, accepted: false },
    { canceled: false, dx: 8, dy: 170, width: 390, accepted: false },
  ])(
    "checks release $dx, $dy at width $width (canceled $canceled)",
    ({ canceled, dx, dy, width, accepted }) => {
      expect(shouldCommitLeadingSwipe(canceled, dx, dy, width)).toBe(accepted);
    },
  );
});
