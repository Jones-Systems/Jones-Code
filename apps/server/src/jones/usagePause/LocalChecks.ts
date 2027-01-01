import type { PauseCopy, PauseMachine, PauseRule } from "@t3tools/contracts/jones/usagePause";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Outbox from "../../orchestration-v2/EffectOutbox.ts";
import * as Settings from "../../serverSettings.ts";
import { canonicalJson } from "../remoteDelegation/shared.ts";
import * as Enforcement from "./Enforcement.ts";
import { evaluate, latest, staleKey, type Inventory } from "./policy.ts";
import * as Store from "./Store.ts";

// Local scans and authenticated peer writes share one serialized decision and receipt.
export const makeLocalChecks = Effect.fn("UsagePause.makeLocalChecks")(function* (
  local: Effect.Effect<Inventory>,
  retryRead: Effect.Effect<void>,
  peers: () => readonly PauseMachine[],
) {
  const store = yield* Store.Store;
  const { here } = store.read();
  const settings = yield* Settings.ServerSettingsService;
  const outbox = yield* Outbox.EffectOutboxV2;
  const sql = yield* SqlClient.SqlClient;
  let retried = "";
  let lastCheck = 0;
  // A stale snapshot gets one forced retry. The stop clock never depends on an
  // unbounded provider read and a failed retry never extends the old sample.
  const freshLocal = Effect.fn("UsagePause.freshLocal")(function* (
    rules: readonly PauseRule[],
    now: number,
  ) {
    const input = yield* local;
    const key = staleKey(
      input.readings.filter((r) =>
        rules.some((rule) => rule.driver === r.driver && rule.mode !== "off"),
      ),
      now,
    );
    const retry = key && key !== retried;
    retried = key;
    if (!retry) return input;
    yield* retryRead.pipe(Effect.timeout(3500), Effect.ignore);
    return yield* local;
  });
  const tick = Effect.fn("UsagePause.tick")(function* (replica?: {
    copy: PauseCopy;
    session: string;
  }) {
    const now = yield* Clock.currentTimeMillis;
    const current = store.read();
    const remote = peers();
    const rules = (yield* settings.getSettings).usagePauseRules.rules;
    let copies = current.copies;
    const original = copies.find((c) => c.origin === here);
    if (
      !replica &&
      (rules.length || original) &&
      canonicalJson(original?.rules ?? []) !== canonicalJson(rules)
    ) {
      const revision = (original?.revision ?? 0) + 1;
      copies = [
        ...copies.filter((c) => c.origin !== here),
        {
          origin: here,
          revision,
          rules,
          readings: original?.readings ?? [],
          triggers: [],
          session: null,
        },
      ];
    }
    if (replica) {
      const { copy, session } = replica;
      if (copy.probe) {
        const input = yield* freshLocal(copy.rules, now);
        return {
          environmentId: here,
          revision: copy.revision,
          checked: now,
          records: [],
          readings: latest(
            input.readings.filter((r) => copy.rules.some((rule) => rule.driver === r.driver)),
            now,
          ),
        };
      }
      const old = copies.find((c) => c.origin === copy.origin);
      if (
        copy.origin === here ||
        (old &&
          (old.session !== session ||
            old.revision > copy.revision ||
            (old.revision === copy.revision &&
              canonicalJson(old.rules) !== canonicalJson(copy.rules))))
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Pause rule owner or revision changed.",
        });
      }
      copies = [...copies.filter((c) => c.origin !== copy.origin), { ...copy, session }];
    }
    if (!copies.length) return;
    const input = yield* freshLocal(
      copies.flatMap((c) => c.rules),
      now,
    );
    copies = copies.map((copy) =>
      copy.origin !== here
        ? copy
        : {
            ...copy,
            readings: latest(
              [...remote.flatMap((m) => m.receipt?.readings ?? []), ...copy.readings].filter((r) =>
                rules.some((rule) => rule.driver === r.driver),
              ),
              now,
            ),
          },
    );
    const records = copies.flatMap((copy) =>
      copy.rules.map((rule) => {
        const previous = current.records.find(
          (r) => r.origin === copy.origin && r.rule.id === rule.id,
        );
        if (rule.mode === "off" && previous?.rule.mode === "off") return previous;
        const shared = copy.readings;
        const witness =
          copy.origin === here
            ? remote
                .flatMap((m) => m.receipt?.records ?? [])
                .find((r) => r.origin === here && r.rule.id === rule.id && r.trigger)?.trigger
            : copy.triggers.find((t) => t.id === rule.id)?.decision;
        return evaluate(
          copy.origin,
          rule,
          { ...input, readings: [...input.readings, ...shared] },
          now,
          previous,
          witness ?? undefined,
        );
      }),
    );
    for (const record of records) {
      const d = record.decision;
      if (
        current.records.some(
          (r) => r.origin === record.origin && r.rule.id === record.rule.id && r.decision === d,
        )
      )
        continue;
      yield* Effect.logInfo("Usage pause decision", {
        ruleId: record.rule.id,
        mode: record.rule.mode,
        floor: record.rule.floor,
        at: d.at,
        total: d.total,
        reason: d.reason,
        readings: d.readings.map(({ key, left, checked }) => ({ key, left, checked })),
      });
    }
    records.push(...Enforcement.pendingReleases(current.records, records, now));
    // Install the start fence before reading the census so a concurrent start belongs to one side.
    const before = canonicalJson(current.records.map((r) => [r.rule, r.instances, r.trigger?.at]));
    yield* store.write({ here, copies, records });
    if (before !== canonicalJson(records.map((r) => [r.rule, r.instances, r.trigger?.at])))
      yield* outbox.notifyAvailable();
    if (records.some(Enforcement.needsCheck)) {
      const runs = yield* Enforcement.observe(records).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
      const checked = Enforcement.reconcile(records, here, runs);
      yield* store.write({ here, copies, records: checked });
    }
    lastCheck = now;
    if (replica) {
      const { copy } = replica;
      return {
        environmentId: here,
        revision: copy.revision,
        checked: lastCheck,
        records: Store.configuredRecords(store.read()).filter((r) => r.origin === copy.origin),
        readings: latest(
          input.readings.filter((r) => copy.rules.some((rule) => rule.driver === r.driver)),
          now,
        ),
      };
    }
  });

  return { tick, checkedAt: () => lastCheck };
});
