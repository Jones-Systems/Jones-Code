import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import {
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpThreadReadResult,
} from "../orchestratorMcp.ts";
import {
  HostStartAdmissionHoldReason,
  HostStartAdmissionModeUpdateInput,
  HostStartAdmissionReadInput,
  HostStartAdmissionSnapshot,
  HostStartAdmissionStatus,
} from "./hostStartAdmission.ts";

const decodeEarlierRequest = Schema.decodeUnknownSync(Schema.Struct({}));

describe("host start admission MCP contracts", () => {
  it("decodes optional hostAdmission status without breaking existing delegate_task payloads", () => {
    const decodeStatus = Schema.decodeUnknownSync(HostStartAdmissionStatus);
    const held = decodeStatus({
      state: "held",
      reason: "macos_swap_hold",
      detail:
        "macOS 20s combined swap average (182.4 MiB/s) exceeds 150 MiB/s; holding new batches until recheck at 2026-12-02T06:00:30.000Z.",
      nextEligibleAt: "2026-12-02T06:00:30.000Z",
      queuePosition: 2,
      queueDepth: 5,
      batchCap: 4,
      cooldownMs: 10_000,
      swapAverageMiBPerSec: 182.4,
      swapThresholdMiBPerSec: 150,
    });
    expect(held.reason).toBe("macos_swap_hold");
    expect(held.nextEligibleAt).toBe("2026-12-02T06:00:30.000Z");

    const decodeDelegate = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskResult);
    const base = {
      taskId: "node:1",
      childThreadId: "thread:1",
      childRunId: "run:1",
      childNodeId: "node:1",
      status: "starting",
      workState: "working",
      hasPendingChildRuns: false,
      latestTerminalRunId: null,
      latestTerminalStatus: null,
      latestTerminalSummary: null,
      latestTerminalResultContextTransferId: null,
      providerInstanceId: "codex",
      model: "gpt-5",
      summary: null,
      resultContextTransferId: null,
      hasPendingQuestion: false,
      pendingApproval: null,
      waitTimedOut: false,
    };
    expect(decodeDelegate(base).hostAdmission).toBeUndefined();
    expect(decodeDelegate({ ...base, hostAdmission: held }).hostAdmission).toEqual(held);
  });

  it("decodes optional hostStartAdmission snapshot on orchestrator_capabilities and thread read", () => {
    const decodeSnapshot = Schema.decodeUnknownSync(HostStartAdmissionSnapshot);
    const snapshot = decodeSnapshot({
      profile: "macos_laptop",
      batchCap: 4,
      batchUsed: 4,
      cooldownMs: 10_000,
      state: "held",
      holdReason: "batch_cooldown",
      detail:
        "Host start batch cap (4/batch) reached; 10s cooldown active until 2026-12-02T06:00:10.000Z.",
      nextEligibleAt: "2026-12-02T06:00:10.000Z",
      queueDepth: 3,
      swapHoldEnabled: true,
      swapWindowMs: 20_000,
      swapThresholdMiBPerSec: 150,
      swapRecheckMs: 30_000,
      swapAverageMiBPerSec: 12.5,
    });
    const decodeCapabilities = Schema.decodeUnknownSync(OrchestratorMcpCapabilitiesResult);
    const baseCapabilities = {
      parentThreadId: null,
      inheritedProviderInstanceId: null,
      inheritedModel: null,
      runtimeMode: "full-access",
      interactionMode: "default",
      providers: [],
      features: {
        appOwnedSubagents: true,
        asyncPolling: true,
        cancellation: true,
        batchThreadCreation: true,
        threadManagement: true,
        incrementalThreadRead: true,
        scheduledTasks: true,
        maxBatchThreads: 20,
      },
    };
    expect(decodeCapabilities(baseCapabilities).hostStartAdmission).toBeUndefined();
    expect(
      decodeCapabilities({ ...baseCapabilities, hostStartAdmission: snapshot }).hostStartAdmission,
    ).toEqual(snapshot);

    const decodeThreadRead = Schema.decodeUnknownSync(OrchestratorMcpThreadReadResult);
    expect(
      decodeThreadRead({
        thread: {
          threadId: "thread:1",
          projectId: "proj:1",
          title: "Worker",
          createdBy: "agent",
          creationSource: "mcp",
          status: "starting",
          providerInstanceId: "codex",
          model: "gpt-5",
          runtimeMode: "full-access",
          interactionMode: "default",
          linkedPullRequest: null,
          titleRegeneration: null,
          branch: null,
          worktreePath: null,
          archived: false,
          settled: false,
          settledAt: null,
          snoozed: false,
          snoozedUntil: null,
          runCount: 1,
          itemCount: 0,
          pendingRequestCount: 0,
          createdAt: "2026-12-02T06:00:00.000Z",
          updatedAt: "2026-12-02T06:00:00.000Z",
          latestRunId: "run:1",
          activeRunId: "run:1",
          parentThreadId: null,
          relationshipToParent: null,
        },
        recentRuns: [],
        items: [],
        nextPosition: null,
        hasMore: false,
        hostAdmission: {
          state: "held",
          reason: "batch_cooldown",
          detail: "Held",
          nextEligibleAt: "2026-12-02T06:00:10.000Z",
          batchCap: 4,
          cooldownMs: 10_000,
        },
      }).hostAdmission?.reason,
    ).toBe("batch_cooldown");
  });

  it("keeps a load hold readable by clients that predate it", () => {
    const loadHold = {
      state: "held",
      reason: "batch_cooldown",
      detail: "Host is overloaded: 1-minute load is 200% of 16 CPUs.",
      nextEligibleAt: "2026-12-24T06:00:30.000Z",
      batchCap: 10,
      cooldownMs: 10_000,
      hostLoad: {
        mode: "enforce",
        held: true,
        slowPercent: 150,
        holdPercent: 200,
        loadPercent: 200,
        cpuPressurePercent: 40,
        logicalCpus: 16,
      },
    };
    const decodeStatus = Schema.decodeUnknownSync(HostStartAdmissionStatus);
    expect(decodeStatus(loadHold)).toEqual(loadHold);

    // The released shape: the same closed reasons, without `hostLoad`.
    const { hostLoad: _hostLoad, ...releasedFields } = HostStartAdmissionStatus.fields;
    const decodeReleased = Schema.decodeUnknownSync(Schema.Struct(releasedFields));
    const { hostLoad: _load, ...withoutLoad } = loadHold;
    expect(decodeReleased(loadHold)).toEqual(withoutLoad);
    expect(() => decodeReleased({ ...loadHold, reason: "host_load_hold" })).toThrow();
    expect(HostStartAdmissionHoldReason.literals).toEqual([
      "batch_cooldown",
      "macos_swap_hold",
      "reserved_capacity",
    ]);
  });

  it("validates standard, fast, and bounded custom mode update inputs", () => {
    const decodeUpdate = Schema.decodeUnknownSync(HostStartAdmissionModeUpdateInput);
    expect(decodeUpdate({ mode: "standard" })).toEqual({ mode: "standard" });
    expect(decodeUpdate({ mode: "fast" })).toEqual({ mode: "fast" });
    expect(
      decodeUpdate({
        mode: "custom",
        custom: {
          batchCap: 25,
          cooldownMs: 3_000,
          swapHoldEnabled: false,
          swapThresholdMiBPerSec: 250,
        },
      }),
    ).toEqual({
      mode: "custom",
      custom: {
        batchCap: 25,
        cooldownMs: 3_000,
        swapHoldEnabled: false,
        swapThresholdMiBPerSec: 250,
      },
    });

    expect(() => decodeUpdate({ mode: "custom", custom: { batchCap: 0 } })).toThrow();
    expect(() => decodeUpdate({ mode: "custom", custom: { batchCap: 101 } })).toThrow();
    expect(() => decodeUpdate({ mode: "custom", custom: { cooldownMs: -1 } })).toThrow();
    expect(() => decodeUpdate({ mode: "custom", custom: { cooldownMs: 300_001 } })).toThrow();
    expect(() => decodeUpdate({ mode: "custom", custom: { swapThresholdMiBPerSec: 5 } })).toThrow();

    const load = {
      mode: "custom",
      custom: { loadHoldMode: "record", loadSlowPercent: 120, loadHoldPercent: 180 },
    };
    expect(decodeUpdate(load)).toEqual(load);
    expect(() => decodeUpdate({ mode: "custom", custom: { loadHoldPercent: 49 } })).toThrow();
    expect(() => decodeUpdate({ mode: "custom", custom: { loadHoldMode: "maybe" } })).toThrow();
  });

  it("keeps per-run reads compatible with servers and clients that predate them", () => {
    const decodeInput = Schema.decodeUnknownSync(HostStartAdmissionReadInput);
    expect(decodeInput({})).toEqual({});
    // An older server declares an empty request, so naming a run does not fail the read.
    expect(() => decodeEarlierRequest({ runId: "run:1" })).not.toThrow();

    const open = {
      profile: "linux",
      batchCap: 10,
      batchUsed: 0,
      cooldownMs: 10_000,
      state: "open",
      holdReason: null,
      detail: null,
      nextEligibleAt: null,
      queueDepth: 0,
      swapHoldEnabled: false,
    };
    const decodeSnapshot = Schema.decodeUnknownSync(HostStartAdmissionSnapshot);
    expect(decodeSnapshot(open)).not.toHaveProperty("runHold");
    expect(decodeSnapshot({ ...open, runHold: null }).runHold).toBeNull();
  });
});
