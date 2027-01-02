import { describe, expect, it } from "vite-plus/test";
import type {
  HostStartAdmissionSnapshot,
  HostStartAdmissionStatus,
} from "@t3tools/contracts/jones/hostStartAdmission";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { presentRunStartHold, startHoldRunId, waitingStart } from "./runStartHold.ts";
import { hasThreadProviderActivity, threadActivityLabel } from "./threadActivityLabel.ts";
import { ProviderTurnId, RunId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";

describe("threadActivityLabel", () => {
  it("waits for server acknowledgement on a first send or after a settled run", () => {
    expect(threadActivityLabel(null)).toBe("Connecting");
    for (const status of [
      "completed",
      "failed",
      "cancelled",
      "interrupted",
      "rolled_back",
    ] as const) {
      expect(threadActivityLabel(status)).toBe("Connecting");
    }
  });

  it("separates accepted startup from a confirmed active run", () => {
    expect(threadActivityLabel("preparing")).toBe("Starting");
    expect(threadActivityLabel("queued")).toBe("Starting");
    expect(threadActivityLabel("starting")).toBe("Starting");
    expect(threadActivityLabel("running")).toBe("Starting");
    expect(threadActivityLabel("waiting")).toBe("Starting");
    expect(threadActivityLabel("running", false, true)).toBe("Thinking");
    expect(threadActivityLabel("waiting", false, true)).toBe("Thinking");
  });

  it("recognizes confirmed runless activity without letting it hide startup", () => {
    expect(threadActivityLabel(null, true)).toBe("Thinking");
    expect(threadActivityLabel("completed", true)).toBe("Thinking");
    expect(threadActivityLabel("starting", true)).toBe("Starting");
  });
});

it("requires native work from the current run and provider turn before showing Thinking", () => {
  const runId = RunId.make("current-run");
  const providerTurnId = ProviderTurnId.make("current-turn");
  const nativeItemRef = {
    driver: ProviderDriverKind.make("codex"),
    nativeId: "item",
    strength: "strong" as const,
  };
  const item = { runId, providerTurnId, nativeItemRef, type: "reasoning" as const };
  expect(hasThreadProviderActivity([], runId, providerTurnId)).toBe(false);
  expect(hasThreadProviderActivity([item], runId, providerTurnId)).toBe(true);
  expect(hasThreadProviderActivity([item], runId, null)).toBe(false);
  expect(hasThreadProviderActivity([item], RunId.make("new-run"), providerTurnId)).toBe(false);
  expect(hasThreadProviderActivity([item], runId, ProviderTurnId.make("new-attempt-turn"))).toBe(
    false,
  );
  for (const type of ["user_message", "system_notice", "notification", "error"] as const) {
    expect(hasThreadProviderActivity([{ ...item, type }], runId, providerTurnId)).toBe(false);
  }
  expect(
    hasThreadProviderActivity(
      [{ ...item, type: "command_execution", nativeItemRef: null }],
      runId,
      providerTurnId,
    ),
  ).toBe(false);
});

describe("why a starting run has not started", () => {
  const runId = RunId.make("held-run");
  const load = {
    mode: "enforce",
    held: true,
    slowPercent: 150,
    holdPercent: 200,
    loadPercent: 20,
    logicalCpus: 10,
  } as const;
  const batch = {
    state: "held",
    reason: "batch_cooldown",
    detail: "Server detail.",
    nextEligibleAt: "2027-01-01T00:00:15.000Z",
    batchCap: 4,
    cooldownMs: 10_000,
  } as const;
  /** The host as a whole is held for memory, whatever the run's own state is. */
  const answer = (run: { readonly runHold?: HostStartAdmissionStatus | null }) =>
    AsyncResult.success<HostStartAdmissionSnapshot | null, string>({
      profile: "macos_laptop",
      batchCap: 4,
      batchUsed: 0,
      cooldownMs: 10_000,
      state: "held",
      holdReason: "batch_cooldown",
      detail: batch.detail,
      nextEligibleAt: batch.nextEligibleAt,
      queueDepth: 1,
      swapHoldEnabled: true,
      hostLoad: { ...load, memoryHeld: true },
      ...run,
    });

  it("asks only about a run that has yet to start, on a server that can answer", () => {
    const supported = { runStartHold: true };
    expect(startHoldRunId({ runId, status: "starting" }, supported)).toBe(runId);
    expect(startHoldRunId({ runId, status: "preparing" }, supported)).toBe(runId);
    expect(startHoldRunId({ runId, status: "queued" }, supported)).toBe(runId);
    for (const status of ["running", "interrupted", "cancelled", "completed"] as const) {
      expect(startHoldRunId({ runId, status }, supported)).toBeNull();
    }
    expect(startHoldRunId(null, supported)).toBeNull();
    expect(startHoldRunId({ runId, status: "starting" }, {})).toBeNull();
  });

  it("asks about the first held message once nothing is running", () => {
    const queued = (id: string, queueHeld: boolean) =>
      ({ id: RunId.make(id), status: "queued", queueHeld }) as OrchestrationV2Run;
    const runs = [queued("free", false), queued("parked", true), queued("behind", true)];
    const completed = { runId, status: "completed" } as const;
    expect(waitingStart(completed, runs)?.runId).toBe("parked");
    expect(waitingStart(completed, runs.slice(0, 1))).toBe(completed);
    const running = { runId, status: "running" } as const;
    expect(waitingStart(running, runs)).toBe(running);
  });

  it("never infers a run's hold from the host-wide state or a failed read", () => {
    const failed = AsyncResult.failure<HostStartAdmissionSnapshot | null, string>(
      Cause.fail("offline"),
      { previousSuccess: Option.some(answer({ runHold: batch })) },
    );
    for (const result of [answer({}), answer({ runHold: null }), failed, AsyncResult.initial()]) {
      expect(presentRunStartHold(result)).toBeNull();
    }
  });

  it.each<[Partial<HostStartAdmissionStatus>, string]>([
    [{ hostLoad: { ...load, memoryHeld: true } }, "Waiting for host memory pressure to clear"],
    [{ hostLoad: { ...load, loadPercent: 210 } }, "Waiting for host load to clear"],
    [{ hostLoad: load }, "Waiting for its turn to start"],
    [{}, "Waiting for its turn to start"],
    [{ reason: "macos_swap_hold" }, "Waiting for host memory swapping to settle"],
    [{ reason: "reserved_capacity" }, "Waiting for other agents to finish starting"],
    [
      { startHold: { blocker: "subagents", waits: true } },
      "Waiting for the previous agent's background work to finish",
    ],
    [{ startHold: { blocker: "exit", waits: true } }, "Waiting for the previous agent to finish"],
    [
      { startHold: { blocker: "shared_folder", waits: true } },
      "Waiting for another agent working in this folder",
    ],
    [
      { startHold: { blocker: "writer", waits: false } },
      "Not sent yet. Choose Resume to try again",
    ],
    [{ startHold: { blocker: "a later reason", waits: true } }, "Waiting for its turn to start"],
  ])("names the hold %j", (hold, label) => {
    expect(presentRunStartHold(answer({ runHold: { ...batch, ...hold } }))).toBe(label);
  });
});
