import { describe, expect, it } from "vite-plus/test";
import { RunId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { makeThreadFixture } from "../../test-fixtures";
import { resolveNavigationAttentionPill } from "./attention";

const runtime = {
  status: "running" as const,
  activeRunId: null,
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerName: "Codex",
  lastError: null,
  updatedAt: "2026-11-16T12:00:00.000Z",
};

describe("composed navigation attention", () => {
  it("keeps a startup distinct from provider work and a blocked run distinct from both", () => {
    const thread = makeThreadFixture({ runtime });
    expect(resolveNavigationAttentionPill({ thread })?.label).toBe("Working");
    expect(
      resolveNavigationAttentionPill({
        thread: { ...thread, runtime: { ...runtime, status: "starting" } },
      })?.label,
    ).toBe("Connecting");
    expect(
      resolveNavigationAttentionPill({
        thread: { ...thread, blockedOnThreadWait: true },
      }),
    ).toMatchObject({ label: "Waiting", pulse: false });
  });

  it("retains upstream guest attention below Jones child input and approval", () => {
    const thread = makeThreadFixture({ runtime, pendingGuestMessageCount: 1 });
    expect(resolveNavigationAttentionPill({ thread })?.label).toBe("Guest Request");
    expect(
      resolveNavigationAttentionPill({
        thread: { ...thread, pendingSubagentRequest: "user_input" },
      })?.label,
    ).toBe("Awaiting Input");
    expect(
      resolveNavigationAttentionPill({
        thread: { ...thread, pendingSubagentRequest: "approval" },
      })?.label,
    ).toBe("Pending Approval");
  });

  it("labels input only the user can finish outside the thread as Needs you", () => {
    const thread = makeThreadFixture({
      runtime,
      hasPendingUserInput: true,
      pendingBackgroundTasks: [{ taskId: "sign-in", kind: "command", needsUserAction: true }],
    });
    expect(resolveNavigationAttentionPill({ thread })).toMatchObject({
      label: "Needs you",
      colorClass: "text-indigo-600 dark:text-indigo-300/90",
    });
    expect(
      resolveNavigationAttentionPill({
        thread: { ...thread, pendingSubagentRequest: "user_input" },
      })?.label,
    ).toBe("Awaiting Input");
  });

  it("shows unseen permission denials ahead of passive monitors", () => {
    const thread = makeThreadFixture({
      runtime: { ...runtime, status: "completed" },
      latestRun: {
        runId: RunId.make("denied"),
        status: "completed",
        requestedAt: null,
        startedAt: null,
        completedAt: "2026-11-16T12:00:00.000Z",
        assistantMessageId: null,
      },
      lastVisitedAt: "2026-11-16T11:59:00.000Z",
      pendingBackgroundTasks: [{ taskId: "pr-watch", kind: "monitor" }],
    });
    const denied = { ...thread, source: { ...thread.source, latestRunPermissionDenied: true } };

    expect(resolveNavigationAttentionPill({ thread: denied })?.label).toBe("Needs you");
    expect(
      resolveNavigationAttentionPill({
        thread: { ...denied, lastVisitedAt: "2026-11-16T12:01:00.000Z" },
      })?.label,
    ).toBe("Waiting");
  });
});
