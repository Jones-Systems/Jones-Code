import * as Schema from "effect/Schema";

import { IsoDateTime } from "../baseSchemas.ts";

/**
 * Optional run diagnostics on the MCP scheduled-task summary. Additive: a client that predates
 * them ignores the fields, and a client that reads them from an older server sees none.
 */
export const ScheduledTaskDiagnosticsFields = {
  lastRunAt: Schema.optional(Schema.NullOr(IsoDateTime)).annotate({
    description: "When the task last started a run, or null if it has never run.",
  }),
  lastRunError: Schema.optional(Schema.NullOr(Schema.String)).annotate({
    description: "Why the last run failed or was skipped, or null.",
  }),
  runCount: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: "How many runs have completed.",
  }),
  overdueMs: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description:
      "Present only while an enabled task is past its nextRunAt without having started: how late it is.",
  }),
};

/** Milliseconds an enabled task is past its next run, or undefined when it is not overdue. */
export function scheduledTaskOverdueMs(
  task: { readonly enabled: boolean; readonly nextRunAt: string | null },
  nowMs: number,
): number | undefined {
  if (!task.enabled || task.nextRunAt === null) return undefined;
  const dueAtMs = Date.parse(task.nextRunAt);
  return Number.isFinite(dueAtMs) && dueAtMs < nowMs ? Math.round(nowMs - dueAtMs) : undefined;
}
