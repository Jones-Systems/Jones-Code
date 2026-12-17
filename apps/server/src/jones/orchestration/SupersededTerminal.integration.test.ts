import { describe, it, assert } from "@effect/vitest";
import { historyScenario } from "./HistoricalTerminalHistory.testkit.ts";
import {
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Trace from "./SupersededTerminalTrace.ts";

it.effect("current snapshot and matching logical terminal leave no history-loss diagnostic", () =>
  historyScenario({ mode: "current", logicalAfterSnapshot: true }),
);

it.effect(
  "successful historical snapshot and matching logical terminal leave no history-loss diagnostic",
  () => historyScenario({ mode: "superseded-same-session", consumer: true }),
);

it.effect("requires native terminal evidence to settle a superseded attempt", () =>
  historyScenario({ mode: "superseded-same-session", localTerminalBeforeNative: true }),
);

it.effect("retains sealed Cursor roster evidence alongside a superseded native terminal", () =>
  historyScenario({ mode: "superseded-same-session", historicalCursorRoster: true }),
);

it.effect("accepts a witnessed late Cursor roster closure for a superseded attempt", () =>
  historyScenario({
    mode: "superseded-same-session",
    historicalCursorRoster: true,
    lateCursorSeal: true,
  }),
);

it.effect.each([false, true])(
  "retains the old terminal when restart selects another account, reused account: %s",
  (reusedAccount) =>
    historyScenario({ mode: "superseded-rebound-session", accountSwitch: true, reusedAccount }),
);

it.effect.each([false, true])(
  "retains an account-switch terminal for a failed successor, reused account: %s",
  (reusedAccount) =>
    historyScenario({ mode: "failed-replacement", accountSwitch: true, reusedAccount }),
);

it.effect.each([
  "session",
  "instance",
  "conversation",
  "generation",
  "revision",
  "old-session",
  "old-instance",
] as const)("refuses account-switch history after %s drift", (replacementChange) =>
  historyScenario({
    mode: "changed-replacement",
    accountSwitch: true,
    reusedAccount: true,
    replacementChange,
  }),
);

it.effect.each(["changed-replacement", "wrong-generation", "advanced-successor"] as const)(
  "refuses account-switch terminal history when its captured proof changes: %s",
  (mode) => historyScenario({ mode, accountSwitch: true }),
);

it.effect("preserves the raw rejection reason after its logical terminal companion", () =>
  historyScenario({ mode: "changed-replacement", logicalCompanion: true }),
);

it.effect(
  "retains the exact interrupted snapshot after a committed restart and exhausted pending-input admission",
  () => historyScenario({ mode: "superseded-same-session", normalizationFailure: true }),
);

it.effect(
  "consumes snapshot then logical terminal after restart without settling the successor or repeating control",
  () =>
    historyScenario({
      mode: "superseded-same-session",
      normalizationFailure: true,
      consumer: true,
    }),
);

it.effect.each([
  "advanced-successor",
  "wrong-generation",
  "unrelated-successor",
  "wrong-native-turn",
] as const)("preserves the original normalization error when historical proof refuses %s", (mode) =>
  historyScenario({ mode, normalizationFailure: true }),
);

it.effect(
  "refuses terminal history without runtime evidence after ordinary normalization fails",
  () =>
    historyScenario({
      mode: "ordinary-current-guard-race",
      normalizationFailure: true,
      missingEvidence: true,
    }),
);

it.effect(
  "does not reconstruct a historical snapshot from a logical terminal after ordinary normalization fails",
  () =>
    historyScenario({
      mode: "ordinary-current-guard-race",
      normalizationFailure: true,
      logicalOnly: true,
    }),
);

it.effect.each(["ordinary-current-guard-race", "ordinary-owner-guard-race"] as const)(
  "records an ineligible loss diagnostic after a logical terminal's actual %s refusal",
  (mode) => historyScenario({ mode, logicalOnly: true }),
);

it.effect.each(["found", "missing", "unavailable", "mismatched"] as const)(
  "reconciles an uncertain historical commit with exact retained readback: %s",
  (readback) =>
    historyScenario({ mode: "ordinary-same-session-race", uncertainPublication: true, readback }),
);

describe("superseded terminal trace", () => {
  const key: Trace.Key = {
    threadId: ThreadId.make("thread:trace"),
    runId: RunId.make("run:trace"),
    providerThreadId: ProviderThreadId.make("provider-thread:trace"),
    providerTurnId: ProviderTurnId.make("turn:trace"),
    interruptedAttemptId: RunAttemptId.make("attempt:trace"),
  };
  it.effect("keeps only allowlisted reasons for the exact old provider-turn identity", () =>
    Effect.sync(() => {
      const trace = Trace.make();
      for (const reason of Trace.reasons) {
        trace.record(key, reason);
        assert.equal(trace.read(key), reason);
      }
      for (const field of Object.keys(key) as Array<keyof Trace.Key>) {
        assert.isUndefined(trace.read({ ...key, [field]: "different" }));
      }
      trace.record(key, "private error text" as Trace.Reason);
      assert.equal(trace.read(key), "write_error");
      trace.clear(key);
      assert.isUndefined(trace.read(key));
    }),
  );
  it.effect("evicts the least recently recorded diagnostic at the cap", () =>
    Effect.sync(() => {
      const trace = Trace.make(2);
      const next = { ...key, providerTurnId: ProviderTurnId.make("turn:next") };
      const last = { ...key, providerTurnId: ProviderTurnId.make("turn:last") };
      trace.record(key, "origin");
      trace.record(next, "effect");
      trace.record(key, "successor");
      trace.record(last, "locator");
      assert.isUndefined(trace.read(next));
      assert.equal(trace.read(key), "successor");
      assert.equal(trace.read(last), "locator");
      assert.isUndefined(Trace.make().read(key));
    }),
  );
});
