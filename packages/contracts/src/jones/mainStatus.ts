import * as Schema from "effect/Schema";

import { IsoDateTime } from "../baseSchemas.ts";
import { knownOr } from "./tolerantDecode.ts";

export const MAIN_STATUS_REPORT_SCHEMA = "jones.main-status/v1";

/** Longest failure text kept for display; a report's own text may be longer. */
export const MAIN_STATUS_FAILURE_MAX_LENGTH = 200;

export const MainStatusState = Schema.Literals(["green", "red", "unknown"]);
export type MainStatusState = typeof MainStatusState.Type;

const GITHUB_REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
/** A link the app may open: https, exactly github.com, one Actions run or job, and nothing else. */
const GITHUB_RUN_URL =
  /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/(?:actions\/)?runs\/\d+(?:\/[A-Za-z0-9/_-]*)?$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

const Instant = Schema.String.check(
  Schema.makeFilter(
    (value) =>
      (ISO_INSTANT.test(value) && Number.isFinite(Date.parse(value))) ||
      "Expected an ISO date and time with an offset.",
  ),
);

/**
 * The one JSON line a scheduled task's gate script may print on stdout, whatever its exit code.
 * The script writes it, so every field is untrusted display data.
 */
export const MainStatusReport = Schema.Struct({
  schema: Schema.Literal(MAIN_STATUS_REPORT_SCHEMA),
  repository: Schema.String.check(Schema.isPattern(GITHUB_REPOSITORY)),
  branch: Schema.String.check(Schema.isPattern(/^[\w./-]{1,255}$/)),
  state: MainStatusState,
  /** When the CI run that decides the state finished. */
  finishedAt: Schema.NullOr(Instant),
  redSince: Schema.NullOr(Instant),
  failure: Schema.NullOr(Schema.String),
  runUrl: Schema.NullOr(
    Schema.String.check(Schema.isMaxLength(500), Schema.isPattern(GITHUB_RUN_URL)),
  ),
});
export type MainStatusReport = typeof MainStatusReport.Type;

/** The latest report from one task's gate, as the server keeps it. Servers that predate it omit it. */
export const ScheduledTaskMainStatus = Schema.Struct({
  repository: Schema.String,
  branch: Schema.String,
  // A state added later must not cost an older client the whole task.
  state: knownOr(MainStatusState, "unknown"),
  finishedAt: Schema.NullOr(IsoDateTime),
  redSince: Schema.NullOr(IsoDateTime),
  failure: Schema.NullOr(Schema.String),
  runUrl: Schema.NullOr(Schema.String),
  /** When the gate last ran, by the server's clock. A gate that failed to report counts. */
  checkedAt: IsoDateTime,
});
export type ScheduledTaskMainStatus = typeof ScheduledTaskMainStatus.Type;
