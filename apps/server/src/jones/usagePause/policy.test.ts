import * as DateTime from "effect/DateTime";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PauseRecord, type PauseRule } from "@t3tools/contracts/jones/usagePause";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { holds } from "./admission.ts";
import { actions, reconcile, sendAnyway } from "./Enforcement.ts";
import { evaluate, inventory, staleKey } from "./policy.ts";

const decodeRecord = Schema.decodeSync(Schema.fromJsonString(PauseRecord));
const here = EnvironmentId.make("host-a");
const driver = ProviderDriverKind.make("codex");
const now = Date.parse("2026-12-29T12:00:00Z");
const rule: PauseRule = {
  id: "codex",
  driver,
  expected: [],
  floor: 150,
  fallback: 50,
  mode: "on",
  allow: [],
};
function provider(id: string, left: number | null, email = id, at = now): ServerProvider {
  const checkedAt = DateTime.formatIso(DateTime.makeUnsafe(at));
  return {
    instanceId: ProviderInstanceId.make(id),
    driver,
    enabled: true,
    displayName: id,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email },
    models: [],
    skills: [],
    slashCommands: [],
    checkedAt,
    usageLimits: {
      checkedAt,
      windows: [
        {
          id: "primary",
          label: "5h",
          kind: "session",
          usedPercent: 100 - (left ?? 0),
          resetsAt: DateTime.formatIso(DateTime.makeUnsafe(at + 3_600_000)),
        },
      ],
      ...(left === null ? { unavailable: { reason: "probeFailed" as const } } : {}),
    },
  };
}
const read = (...values: (number | null)[]) =>
  inventory(
    here,
    values.map((value, i) => provider("account" + i, value)),
    [],
  );
it("sums session points at the inclusive floor and counts aliases once, including a failed alias", () => {
  const input = inventory(
    here,
    [
      provider("one", 90, "A@example.com"),
      provider("alias", 90, "a@example.com"),
      provider("missing", null, "A@example.com"),
      provider("two", 60),
    ],
    [],
  );
  const record = evaluate(here, rule, input, now);
  expect(record.trigger?.reason).toBe("combined");
  expect(record.decision.readings).toHaveLength(2);
  expect(record.instances).toHaveLength(4);
  expect(evaluate(here, rule, read(90, 60.1), now).trigger).toBeNull();
});
it("never sums partial readings and uses a strict fallback only for incomplete coverage", () => {
  expect(evaluate(here, rule, read(49, 90, null), now).trigger?.reason).toBe("fallback");
  expect(evaluate(here, rule, read(50, 90, null), now).trigger).toBeNull();
  expect(evaluate(here, rule, read(49, 95, 95), now).trigger).toBeNull();
  expect(evaluate(here, rule, read(null, null), now).trigger).toBeNull();
  expect(staleKey(read(0).readings, now + 600_000)).toBe("");
  expect(staleKey(read(0).readings, now + 600_001)).not.toBe("");
  expect(evaluate(here, rule, read(0), now + 600_000).trigger?.reason).toBe("combined");
  expect(evaluate(here, rule, read(0), now + 600_001).trigger).toBeNull();
  const before = evaluate(here, rule, read(90, 90), now);
  expect(evaluate(here, rule, read(90), now, before).trigger).toBeNull();
  expect(evaluate(here, { ...rule, fallback: null }, read(50, 90, null), now).trigger?.reason).toBe(
    "incomplete",
  );
  expect(evaluate(here, { ...rule, fallback: null }, read(80, 90, null), now).trigger).toBeNull();
});
const run = {
  threadId: ThreadId.make("work"),
  runId: RunId.make("one"),
  instance: ProviderInstanceId.make("account0"),
  title: "Work",
  status: "running",
  latest: 1,
  pending: 0,
  owner: 0,
  ours: 0,
  manuallyHeld: 0,
};
it("counts one login on four machines once and only previews the decision", () => {
  const readings = ["a", "b", "c", "d"].flatMap(
    (id) => inventory(EnvironmentId.make(id), [provider(id, 80, "same@example.com")], []).readings,
  );
  const preview = evaluate(here, { ...rule, mode: "preview" }, { ...read(80), readings }, now);
  expect(preview.decision.total).toBe(80);
  expect(preview.decision.reason).toBe("combined");
  expect(preview.trigger).toBeNull();
  expect(holds(here, [preview])).toEqual([]);
});
it("restores the original grace clock, rechecks long-running turns and releases only its own stops", () => {
  const record = evaluate(here, rule, read(60, 90), now);
  const [started] = reconcile([record], here, [run]);
  expect(actions([started!], [run], now).map((a) => a.kind)).toEqual(["save"]);
  const saved = decodeRecord(
    JSON.stringify({
      ...started,
      entries: [{ ...started!.entries[0], attempted: true, notified: true }],
    }),
  );
  const restored = evaluate(here, rule, read(null, null), now + 400_000, saved);
  expect(actions([restored], [run], now + 899_999)).toEqual([]);
  expect(actions([restored], [run], now + 900_000).map((a) => a.kind)).toEqual(["interrupt"]);
  expect(
    actions([evaluate(here, rule, read(50, 90), now + 1, saved)], [run], now + 1).map(
      (a) => a.kind,
    ),
  ).toEqual(["interrupt"]);
  const requested = { ...restored, entries: [{ ...restored.entries[0]!, requested: true }] };
  expect(reconcile([requested], here, [run])[0]?.entries[0]?.state).toBe("running");
  const done = { ...run, status: "interrupted", ours: 1 };
  const [receipt] = reconcile([requested], here, [done]);
  expect(receipt?.entries[0]?.state).toBe("interrupted");
  const resume = { ...receipt!, rule: { ...rule, mode: "off" as const } };
  expect(actions([resume], [done], now).map((a) => a.kind)).toEqual(["resume"]);
  expect(actions([resume], [{ ...done, ours: 0 }], now)).toEqual([]);
  expect(actions([resume, receipt!], [done], now)).toEqual([]);
});
it("holds only starts on an incomplete sum and lets exactly one owner turn through", () => {
  const fired = evaluate(here, { ...rule, fallback: null }, read(90, null), now);
  const starts = ["scheduled", "child", "owner", "follow-up"].map((id) => ({
    ...run,
    threadId: ThreadId.make(id),
    runId: RunId.make(id),
    pending: 1,
    status: "starting",
    owner: id === "owner" ? 1 : 0,
  }));
  const [record] = reconcile([fired], here, [
    ...starts,
    run,
    { ...run, runId: RunId.make("stopped"), status: "queued", manuallyHeld: 1 },
  ]);
  expect(record?.entries.map((e) => e.state)).toEqual(["held", "held", "held", "held"]);
  expect(holds(here, sendAnyway([record!], RunId.make("child")))[0]?.except).toEqual([]);
  expect(holds(here, sendAnyway([record!], RunId.make("owner")))[0]?.except).toEqual(["owner"]);
  const override = {
    ...record!,
    rule: { ...rule, allow: starts.map((r) => ({ environmentId: here, runId: r.runId })) },
  };
  expect(holds(here, [override])[0]?.except).toEqual(["owner"]);
  expect(holds(EnvironmentId.make("host-b"), [override])[0]?.except).toEqual([]);
  const resume = { ...record!, rule: { ...rule, mode: "off" as const } };
  expect(actions([resume], starts, now)).toHaveLength(2);
  const released = {
    ...resume,
    entries: resume.entries.map((e, i) => (i < 2 ? { ...e, releasedAt: now } : e)),
  };
  expect(actions([released], starts, now + 29_999)).toHaveLength(0);
  expect(actions([released], starts, now + 30_000)).toHaveLength(2);
});
