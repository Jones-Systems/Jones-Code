import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { type IsoDateTime, NodeId, RunId, ThreadId } from "../baseSchemas.ts";
import {
  OrchestratorMcpPoolCreateInput,
  OrchestratorMcpPoolDrainInput,
  OrchestratorMcpPoolSetTargetInput,
  OrchestratorMcpPoolStatusInput,
  OrchestratorMcpPoolStatusResult,
  SlotPoolId,
  defaultSlotPoolCeiling,
  defaultSlotPoolCircuitBreakerThreshold,
  defaultSlotPoolMaxUnknown,
  slotPoolClientRequestId,
} from "./slotPool.ts";

const decodePoolId = Schema.decodeUnknownSync(SlotPoolId);
const decodePoolCreateInput = Schema.decodeSync(OrchestratorMcpPoolCreateInput);
const decodePoolStatusInput = Schema.decodeSync(OrchestratorMcpPoolStatusInput);
const decodePoolSetTargetInput = Schema.decodeSync(OrchestratorMcpPoolSetTargetInput);
const decodePoolDrainInput = Schema.decodeSync(OrchestratorMcpPoolDrainInput);
const decodePoolStatusResult = Schema.decodeSync(OrchestratorMcpPoolStatusResult);

describe("slotPool contracts", () => {
  it("computes default ceiling, maxUnknown, breaker threshold, and deterministic slot clientRequestId", () => {
    expect(defaultSlotPoolCeiling(6)).toBe(8);
    expect(defaultSlotPoolCeiling(8)).toBe(10);
    expect(defaultSlotPoolCeiling(12)).toBe(15);
    expect(defaultSlotPoolMaxUnknown(8, 10)).toBe(2);
    expect(defaultSlotPoolCircuitBreakerThreshold(8)).toBe(4);
    expect(defaultSlotPoolCircuitBreakerThreshold(2)).toBe(3);
    expect(slotPoolClientRequestId("workers-a", 3, 7)).toBe("pool:workers-a:slot:3:gen:7");
  });

  it("validates poolId format and rejects invalid identifiers", () => {
    expect(decodePoolId("pool-main_1:alpha.2")).toBe("pool-main_1:alpha.2");
    expect(() => decodePoolId("   ")).toThrow();
    expect(() => decodePoolId("-leading-dash")).toThrow();
    expect(() => decodePoolId("has space")).toThrow();
  });

  it("decodes pool_create input with JSON-string target and record options", () => {
    const decoded = decodePoolCreateInput({
      poolId: "review-pool",
      targetN: 8,
      template: {
        task: "Run check for slot {{slotIndex}} gen {{generation}}",
        target: JSON.stringify({ providerInstanceId: "codex-default", model: "gpt-5.4" }),
        options: { reasoningEffort: "high" },
        isolation: "worktree",
      },
      clientRequestId: "req-create-1",
    });

    expect(decoded.poolId).toBe("review-pool");
    expect(decoded.targetN).toBe(8);
    expect(decoded.template.target?.model).toBe("gpt-5.4");
    expect(decoded.template.options).toEqual([{ id: "reasoningEffort", value: "high" }]);
    expect(decoded.template.isolation).toBe("worktree");
  });

  it("decodes pool_status, pool_set_target, pool_drain, and full status result", () => {
    expect(decodePoolStatusInput({ poolId: "p1" })).toEqual({
      poolId: "p1",
    });
    expect(
      decodePoolSetTargetInput({
        poolId: "p1",
        targetN: 10,
        resumeBreaker: true,
        releaseQuarantined: true,
      }),
    ).toMatchObject({
      poolId: "p1",
      targetN: 10,
      resumeBreaker: true,
      releaseQuarantined: true,
    });
    const release = { poolId: "p1", releaseQuarantined: true, slotIndex: 0, generation: 2 };
    expect(decodePoolSetTargetInput(release)).toEqual(release);
    expect(
      decodePoolDrainInput({
        poolId: "p1",
        clientRequestId: "drain-1",
      }),
    ).toEqual({
      poolId: "p1",
      clientRequestId: "drain-1",
    });

    const now = "2026-12-02T07:00:00.000Z" as IsoDateTime;
    const status = decodePoolStatusResult({
      poolId: "p1",
      parentThreadId: ThreadId.make("thread-parent"),
      state: "active",
      targetN: 4,
      ceilingC: 5,
      maxUnknown: 2,
      circuitBreakerThreshold: 3,
      consecutiveFailures: 0,
      breakerReason: null,
      counts: {
        live: 3,
        launching: 1,
        needsInput: 0,
        unknown: 0,
        quarantined: 0,
        failed: 1,
        completed: 5,
        vacant: 1,
      },
      slots: [
        {
          slotIndex: 0,
          state: "LIVE",
          generation: 2,
          clientRequestId: "pool:p1:slot:0:gen:2",
          taskId: NodeId.make("node-1"),
          childThreadId: ThreadId.make("thread-child-1"),
          childRunId: RunId.make("run-1"),
          lastError: null,
          lastEvidenceAt: now,
          updatedAt: now,
        },
      ],
      recentEvents: [
        {
          slotIndex: 0,
          generation: 1,
          kind: "completed",
          taskId: NodeId.make("node-0"),
          childThreadId: ThreadId.make("thread-child-0"),
          error: null,
          occurredAt: now,
        },
      ],
      createdAt: now,
      updatedAt: now,
    });

    expect(status.counts.live).toBe(3);
    expect(status.slots[0]?.generation).toBe(2);
    expect(status.recentEvents[0]?.kind).toBe("completed");
  });
});
