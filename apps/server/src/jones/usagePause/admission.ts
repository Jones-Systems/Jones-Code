import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PauseRecord } from "@t3tools/contracts/jones/usagePause";
import * as Context from "effect/Context";
import type * as SqlClient from "effect/sql/SqlClient";

export function holds(here: EnvironmentId, records: readonly PauseRecord[]) {
  return records.flatMap((record) => {
    if (!record.trigger) return [];
    const runs =
      record.rule.mode === "off"
        ? record.entries.filter((e) => e.state === "held" && !e.releasedAt).map((e) => e.runId)
        : null;
    if (runs?.length === 0) return [];
    const except = record.rule.allow
      .filter(
        (a) =>
          a.environmentId === here && record.entries.some((e) => e.runId === a.runId && e.owner),
      )
      .map((a) => a.runId);
    for (const e of record.entries) if (e.owner && e.bypassed) except.push(e.runId);
    return [{ instances: record.instances, runs, except }];
  });
}

export class StartHolds extends Context.Reference<() => ReturnType<typeof holds>>(
  "jones/usagePause/StartHolds",
  {
    defaultValue: () => () => [],
  },
) {}

// Both the claim and wake query use this test. Even a one-shot native start stays pending
// without taking a lease. Stop and queue editing remain available while a rule is active.
export function allowsStart(sql: SqlClient.SqlClient, read: () => ReturnType<typeof holds>) {
  const blocked = read();
  if (!blocked.length) return sql`1 = 1`;
  return sql`NOT (candidate.effect_type IN ('provider-turn.start','provider-turn.restart')
    AND EXISTS (SELECT 1 FROM orchestration_v2_projection_runs AS run
      WHERE run.run_id = coalesce(json_extract(candidate.payload_json,'$.runId'),json_extract(candidate.payload_json,'$.request.runId'))
        AND run.thread_id = candidate.thread_id
        AND EXISTS (SELECT 1 FROM json_each(${JSON.stringify(blocked)}) AS rule
          WHERE run.provider_instance_id IN (SELECT value FROM json_each(rule.value,'$.instances'))
          AND (json_type(rule.value,'$.runs')='null' OR run.run_id IN (SELECT value FROM json_each(rule.value,'$.runs')))
          AND run.run_id NOT IN (SELECT value FROM json_each(rule.value,'$.except')))))`;
}
