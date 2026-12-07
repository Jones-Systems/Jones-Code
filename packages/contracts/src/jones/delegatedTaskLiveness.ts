import * as Schema from "effect/Schema";
import { IsoDateTime } from "../baseSchemas.ts";

/**
 * Authoritative liveness state of a delegated task, separating observed live work
 * from missing or unverified evidence so absent runs never masquerade as running.
 */
export const DelegatedTaskLiveness = Schema.Literals([
  "active",
  "starting",
  "needs_input",
  "unknown",
  "terminal",
]).annotate({
  description:
    "Observed liveness of the delegated task: active (confirmed running/waiting), starting (queued/preparing/starting/awaiting admission), needs_input (blocked on a question or approval), unknown (run evidence missing or unverified), or terminal (settled).",
});
export type DelegatedTaskLiveness = typeof DelegatedTaskLiveness.Type;

export const DelegatedTaskLivenessFields = {
  liveness: Schema.optional(DelegatedTaskLiveness),
  lastEvidenceAt: Schema.optional(Schema.NullOr(IsoDateTime)).annotate({
    description:
      "ISO timestamp of the latest authoritative run or observation evidence for this task, or null when no evidence exists.",
  }),
};
