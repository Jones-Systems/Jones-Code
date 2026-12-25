import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "../baseSchemas.ts";

/** The gate on `schedule_task`. Omitted keeps the stored command, as in the scheduler's own save. */
export const ScheduledTaskGateInputFields = {
  gateScript: Schema.optional(Schema.NullOr(TrimmedNonEmptyString))
    .annotate({
      description:
        "Shell command the server runs before each timed run; the agent starts only on exit 0. Omit to keep, null to remove. Needs full access. Not for webhooks.",
    })
    .annotateKey({ advertiseNull: true }),
};

/** The gate on the MCP scheduled-task summary. Servers that predate it omit the field. */
export const ScheduledTaskGateSummaryFields = {
  gateScript: Schema.optional(Schema.String).annotate({
    description:
      "Command each timed run must pass first. After it stops one, `lastRunError` says so while `lastRunAt` and `runCount` stay unchanged.",
  }),
};

/**
 * `schedule_task` here accepts `gateScript`. The environment capability of the same name only says
 * that the scheduler stores gates, which was true before agents could set one.
 */
export const ScheduledTaskGateFeatureFields = {
  scheduledTaskGateScripts: Schema.optional(Schema.Boolean),
};
