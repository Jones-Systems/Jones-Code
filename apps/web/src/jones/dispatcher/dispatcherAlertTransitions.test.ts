import { expect, it } from "vite-plus/test";
import { observeDispatcherAlert, type DispatcherAlertSnapshot } from "./dispatcherAlertTransitions";

it("baselines the first snapshot and alerts only once per failed run", () => {
  const first = { kind: "run_failed", key: "run-1" } as const;
  const next = { kind: "run_failed", key: "run-2" } as const;
  const baseline = observeDispatcherAlert(undefined, first);
  expect(baseline.notify).toBe(false);
  const cleared = observeDispatcherAlert(baseline.cursor, null);
  expect(observeDispatcherAlert(cleared.cursor, first).notify).toBe(false);
  const newest = observeDispatcherAlert(cleared.cursor, next);
  expect(newest.notify).toBe(true);
  expect(observeDispatcherAlert(newest.cursor, next).notify).toBe(false);
  expect(observeDispatcherAlert(newest.cursor, first).notify).toBe(false);
});

it.each(["needs_checkout", "needs_reset", "unavailable"] as const)(
  "alerts when entering %s and after its recovery",
  (kind) => {
    const issue: DispatcherAlertSnapshot = { kind, key: "slot" };
    const baseline = observeDispatcherAlert(undefined, null);
    const changed = observeDispatcherAlert(baseline.cursor, issue);
    expect(changed.notify).toBe(true);
    expect(observeDispatcherAlert(changed.cursor, issue).notify).toBe(false);
    const recovered = observeDispatcherAlert(changed.cursor, null);
    expect(observeDispatcherAlert(recovered.cursor, issue).notify).toBe(true);
  },
);
