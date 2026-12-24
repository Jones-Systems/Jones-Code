import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { makeRawThreadShell } from "../../test-fixtures";
import {
  addOrchestratorHide,
  orchestratorHideFor,
  partitionOrchestratorQueue,
  readOrchestratorHides,
  removeOrchestratorHides,
  staleOrchestratorHides,
} from "./hiddenItems";
import { orchestratorQueues } from "./queues";

const now = Date.parse("2026-11-27T19:00:00Z");
const threeHours = 10_800_000;

function completed(runId: string, at = now) {
  return presentThreadShell(
    EnvironmentId.make("vps"),
    makeRawThreadShell({
      id: ThreadId.make("thread"),
      latestRunId: RunId.make(runId),
      latestRunCompletedAt: DateTime.makeUnsafe(at),
    }),
  );
}

function waiting(requestId: string | null, environment = "vps") {
  return presentThreadShell(
    EnvironmentId.make(environment),
    makeRawThreadShell({
      id: ThreadId.make("thread"),
      updatedAt: DateTime.makeUnsafe(now),
      pendingRuntimeRequest: requestId
        ? {
            id: RuntimeRequestId.make(requestId),
            kind: "user_input",
            createdAt: DateTime.makeUnsafe(now),
          }
        : null,
    }),
  );
}

describe("Orchestrator hides", () => {
  it("hides one completion through the three-hour boundary and shows the next run", () => {
    const first = completed("run-1");
    const hide = orchestratorHideFor("done", first)!;
    const partition = (thread: typeof first, time: number) =>
      partitionOrchestratorQueue("done", orchestratorQueues([thread], time, () => false).done, [
        hide,
      ]);
    const expiry = now + threeHours;
    expect(partition(first, expiry - 1_000)).toEqual({ visible: [], hidden: [first] });
    expect(staleOrchestratorHides([hide], [first], expiry - 1_000)).toEqual([]);
    expect(partition(first, expiry)).toEqual({ visible: [], hidden: [] });
    expect(staleOrchestratorHides([hide], [], expiry)).toEqual([hide]);

    const second = completed("run-2", now + 5_000);
    expect(partition(second, now + 5_000)).toEqual({ visible: [second], hidden: [] });
    expect(staleOrchestratorHides([hide], [second], now + 5_000)).toEqual([hide]);
  });

  it("keeps a direct request hidden indefinitely and restores that exact request", () => {
    const first = waiting("request-1");
    const other = waiting("request-1", "mac");
    const hide = orchestratorHideFor("input", first)!;
    const hides = addOrchestratorHide([], hide);
    const later = now + 365 * 24 * 60 * 60 * 1_000;
    const stillWaiting = { ...first, updatedAt: new Date(later).toISOString() };
    const { input } = orchestratorQueues([stillWaiting, other], later, () => false);
    expect(staleOrchestratorHides(hides, input, later)).toEqual([]);
    expect(partitionOrchestratorQueue("input", input, hides)).toEqual({
      visible: [other],
      hidden: [stillWaiting],
    });
    const restored = removeOrchestratorHides(hides, [orchestratorHideFor("input", stillWaiting)!]);
    expect(partitionOrchestratorQueue("input", input, restored)).toEqual({
      visible: [other, stillWaiting],
      hidden: [],
    });
    expect(stillWaiting.source.pendingRuntimeRequest?.id).toBe("request-1");
  });

  it("drops a resolved or superseded request without removing a newly hidden replacement", () => {
    const hide = orchestratorHideFor("input", waiting("request-1"))!;
    const replacement = waiting("request-2");
    const replacementHide = orchestratorHideFor("input", replacement)!;
    const stale = staleOrchestratorHides([hide], [replacement], now);
    expect(stale).toEqual([hide]);
    expect(partitionOrchestratorQueue("input", [replacement], [hide])).toEqual({
      visible: [replacement],
      hidden: [],
    });
    expect(removeOrchestratorHides(addOrchestratorHide([hide], replacementHide), stale)).toEqual([
      replacementHide,
    ]);
    expect(staleOrchestratorHides([hide], [waiting(null)], now)).toEqual([hide]);
  });

  it("keeps a child rollup session-only and shows changed activity or a new direct request", () => {
    const rolledUp = { ...waiting(null), pendingSubagentRequest: "approval" as const };
    const hide = orchestratorHideFor("input", rolledUp)!;
    expect(hide.kind).toBe("subagent");
    expect(readOrchestratorHides([hide])).toEqual([]);
    expect(partitionOrchestratorQueue("input", [rolledUp], [hide]).hidden).toEqual([rolledUp]);
    expect(
      partitionOrchestratorQueue("input", [rolledUp], removeOrchestratorHides([hide], [hide]))
        .visible,
    ).toEqual([rolledUp]);
    const changes = [
      { ...rolledUp, pendingSubagentRequest: "user_input" as const },
      { ...rolledUp, updatedAt: new Date(now + 1_000).toISOString() },
      { ...waiting("direct"), pendingSubagentRequest: "approval" as const },
    ];
    for (const changed of changes) {
      expect(partitionOrchestratorQueue("input", [changed], [hide]).visible).toEqual([changed]);
      expect(staleOrchestratorHides([hide], [changed], now)).toEqual([hide]);
    }
    expect(staleOrchestratorHides([hide], [waiting(null)], now)).toEqual([hide]);
  });

  it("preserves hides with empty or partial snapshots and reapplies them after hydration", () => {
    const request = waiting("request-1");
    const completion = completed("run-1");
    const inputHide = orchestratorHideFor("input", request)!;
    const doneHide = orchestratorHideFor("done", completion)!;
    const hides = [inputHide, doneHide];
    expect(staleOrchestratorHides(hides, [], now)).toEqual([]);
    expect(staleOrchestratorHides(hides, [waiting(null, "mac")], now)).toEqual([]);
    expect(partitionOrchestratorQueue("input", [request], hides).hidden).toEqual([request]);
    expect(partitionOrchestratorQueue("done", [completion], hides).hidden).toEqual([completion]);
  });

  it("loads valid durable records while discarding malformed preferences", () => {
    const valid = orchestratorHideFor("input", waiting("request-1"));
    const done = orchestratorHideFor("done", completed("run-1"));
    expect(readOrchestratorHides(undefined)).toBeUndefined();
    expect(readOrchestratorHides({})).toBeUndefined();
    expect(
      readOrchestratorHides([
        valid,
        null,
        { ...valid, environmentId: "" },
        { ...valid, token: 42 },
        { ...done, expiresAt: Infinity },
        { ...done, expiresAt: "tomorrow" },
        done,
      ]),
    ).toEqual([valid, done]);
  });
});
