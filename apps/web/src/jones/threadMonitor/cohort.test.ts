import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { THREAD_MONITOR_LIMITS } from "@t3tools/contracts/jones/desktopThreadMonitor";
import {
  THREAD_MONITOR_GUARDED_SETTLE_CAPABILITY,
} from "@t3tools/contracts/jones/guardedThreadSettlement";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";
import { makeThreadFixture } from "../../test-fixtures";
import { createMonitorList } from "./cohort";
import { testEnvironment, testRow } from "./fixtures.test-support";
import { emptyCounts, MonitorStore, refOf } from "./store";

const now = Date.parse("2026-10-26T07:00:00.000Z");
const at = (offset = 0) => DateTime.makeUnsafe(now + offset);
const thread = { ...makeThreadFixture().source, updatedAt: at() };
const input = (shell: OrchestrationV2ThreadShell = thread) => ({
  environment: testEnvironment,
  threads: [shell],
  projectLabels: new Map([[shell.projectId, "Project"]]),
  canOperate: true,
  canQueue: true,
  canRestore: true,
  guardedSettleCapability: THREAD_MONITOR_GUARDED_SETTLE_CAPABILITY,
});

describe("desktop monitor list updates", () => {
  it("retains a streaming list and only replaces the changed machine when timestamps reorder it", () => {
    const project = createMonitorList();
    const remote = {
      ...input(),
      environment: { ...testEnvironment, environmentId: EnvironmentId.make("remote") },
    };
    const running = { ...thread, status: "running" as const, updatedAt: at(-1) };
    const initial = project([input(running), remote], now);
    const streamed = {
      ...running,
      itemCount: 3,
      visibleItemCount: 2,
      latestVisibleMessage: {
        id: MessageId.make("message"),
        role: "assistant" as const,
        text: "partial",
        updatedAt: at(1),
      },
    };
    expect(project([input(streamed), remote], now + 1)).toBe(initial);
    const newer = project([input({ ...streamed, updatedAt: at(2) }), remote], now + 2);
    expect(newer.rows[1]).toBe(initial.rows[0]);
    expect(newer.rows[0]?.updatedAt).toBe(DateTime.formatIso(at(2)));
    expect(newer.counts).toMatchObject({ working: 1, waiting: 1 });
    const tied = project([input({ ...streamed, updatedAt: at() }), remote], now + 3);
    expect(tied.rows.map((row) => row.environmentId)).toEqual(["environment", "remote"]);
  });

  it("keeps cross-machine attention, action availability and lifetime in the list identity", () => {
    const project = createMonitorList();
    const base = input();
    const initial = project([base], now);
    expect(initial.rows[0]?.actions.settle.available).toBe(true);
    const delegatedAttention = [{ parentThreadId: thread.id, request: "approval" as const }];
    expect(project([{ ...base, delegatedAttention }], now).rows[0]).toMatchObject({
      group: "needsYou",
      pendingChildAttention: "approval",
    });
    expect(project([base], now).counts.needsYou).toBe(0);
    const pendingActionThreadIds = new Set([thread.id]);
    const pending = project([{ ...base, pendingActionThreadIds }], now);
    expect(pending.rows[0]?.actions.reply.available).toBe(false);
    expect(project([base], now).rows[0]?.actions.reply.available).toBe(true);
    expect(project([{ ...base, canRestore: false }], now).rows[0]?.actions).toMatchObject({
      reply: { available: true },
      restore: { available: false },
    });
    const replaced = { ...base, environment: { ...testEnvironment, environmentEpoch: 1 } };
    expect(project([replaced], now).rows[0]?.environmentEpoch).toBe(1);
    expect(project([], now).rows).toEqual([]);
  });

  it("rechecks snooze, future completion, expiry and clock rollback without new shells", () => {
    const project = createMonitorList();
    const done = { ...thread, status: "completed" as const, latestRunCompletedAt: at(2) };
    const snoozed = { ...thread, id: ThreadId.make("snoozed"), snoozedUntil: at(1) };
    const inputs = [{ ...input(), threads: [done, snoozed] }];
    expect(project(inputs, now).nextChange).toBe(now + 1);
    expect(project(inputs, now + 1).counts.waiting).toBe(2);
    const expiry = now + 2 + THREAD_MONITOR_LIMITS.doneWindowMs;
    expect(project(inputs, now + 2)).toMatchObject({ counts: { done: 1 }, nextChange: expiry });
    expect(project(inputs, expiry).counts.done).toBe(0);
    expect(project(inputs, expiry - 1).counts.done).toBe(1);
  });

  it("does not notify or advance the snapshot for a recomputation with equal output", () => {
    const store = new MonitorStore(testEnvironment.publisherGeneration);
    store.register(testEnvironment.environmentId);
    const update = (shell: OrchestrationV2ThreadShell) => {
      const list = createMonitorList()([input(shell)], now);
      store.setCohort(list.environments, list.rows, list.counts);
    };
    update(thread);
    const revision = store.snapshotRevision;
    const notifications: number[] = [];
    store.subscribe(() => notifications.push(store.snapshotRevision));
    update({ ...thread, lastVisitedAt: at() });
    expect(store.snapshotRevision).toBe(revision);
    expect(notifications).toEqual([]);
    update({ ...thread, pendingGuestMessageCount: 1 });
    expect(notifications).toEqual([revision + 1]);
    expect(store.counts.needsYou).toBe(1);
  });

  it("publishes the removal of an expired editor row even if the list stays empty", () => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(now);
    const store = new MonitorStore(testEnvironment.publisherGeneration);
    store.register(testEnvironment.environmentId);
    const row = testRow({ group: "done", completedAt: "2000-01-01T00:00:00.000Z" });
    store.setCohort([testEnvironment], [row], { ...emptyCounts(), done: 1 });
    store.editViewState({
      ...store.viewState,
      revision: 1,
      editor: { ref: refOf(row), quick: true, focused: true, selectionStart: 0, selectionEnd: 0 },
    });
    store.setCohort([testEnvironment], [], emptyCounts());
    expect(store.visibleRows()).toEqual([row]);
    const revision = store.snapshotRevision;
    store.editViewState({ ...store.viewState, revision: 2, editor: null });
    expect(store.snapshotRevision).toBe(revision + 1);
    expect(store.visibleRows()).toEqual([]);
  });
});
