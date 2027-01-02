import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

/**
 * The Error Desk is a list of errors that really happened on one server. A person can start one
 * fixer thread for an error. Nothing here starts one by itself, retries work or looks for faults.
 */
export const ERROR_DESK_ROUTE = "/api/jones/error-desk";
export const ERROR_DESK_SUPERWHISPER_ROUTE = `${ERROR_DESK_ROUTE}/superwhisper` as const;
export const ERROR_DESK_SUMMARY_MAX_LENGTH = 400;
const ERROR_DESK_LIST_MAX = 200;

const ErrorDeskMode = Schema.Literals(["off", "record"]);
const isErrorDeskMode = Schema.is(ErrorDeskMode);

/** A mode this version does not know, such as one a newer server saved, reads as `record`. */
const StoredErrorDeskMode = Schema.Unknown.pipe(
  Schema.decodeTo(
    ErrorDeskMode,
    SchemaTransformation.transform<typeof ErrorDeskMode.Type, unknown>({
      decode: (raw) => (isErrorDeskMode(raw) ? raw : "record"),
      encode: (mode) => mode,
    }),
  ),
);

export const ErrorDeskSettings = Schema.Struct({
  mode: StoredErrorDeskMode.pipe(Schema.withDecodingDefault(Effect.succeed("record"))),
}).pipe(Schema.withDecodingDefault(Effect.succeed({ mode: "record" })));

export const ErrorDeskSettingsPatch = Schema.Struct({ mode: ErrorDeskMode });

/**
 * `fault` is a listed software fault, `needs_owner` needs a person, `unknown` is everything the
 * list does not name. Expected refusals and usage limits never become incidents.
 */
export const ErrorDeskVerdict = Schema.Literals(["fault", "needs_owner", "unknown"]);
export type ErrorDeskVerdict = typeof ErrorDeskVerdict.Type;

export const ErrorDeskSource = Schema.Literals([
  "thread_start",
  "provider_switch",
  "manual",
  "superwhisper",
]);
export type ErrorDeskSource = typeof ErrorDeskSource.Type;

/** Missing evidence of a provider turn leaves delivery `uncertain`. */
export const ErrorDeskDeliveryCertainty = Schema.Literals(["confirmed_unsent", "uncertain"]);
export type ErrorDeskDeliveryCertainty = typeof ErrorDeskDeliveryCertainty.Type;

export const ErrorDeskIncidentId = Schema.String.check(
  Schema.isPattern(/^err-[0-9a-f]{12}-[1-9][0-9]{0,8}$/u),
);

/** A lowercase slug. Codes are stored and shown, so free text never fits one. */
export const ErrorDeskCode = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,63}$/u));

const PullRequestUrl = Schema.String.check(
  Schema.isMaxLength(300),
  Schema.isPattern(/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9][0-9]*$/u),
);

/** The latest thread the desk started for an incident. */
const ErrorDeskFixer = Schema.Struct({
  threadId: Schema.String,
  startedAt: Schema.String,
  /**
   * `starting`: the launch is not confirmed, and starting again finishes that same launch.
   * `active`: the thread is open. `ended`: it was settled, archived, deleted or never created.
   */
  state: Schema.String,
});

/** A full commit ID, as `git rev-parse` prints it. */
export const ErrorDeskCommit = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/u));

/** How far a merged fix has come. Only real use on a build that contains it proves it. */
const ErrorDeskFix = Schema.Struct({
  mergedSha: Schema.String,
  /** When a build with the fix was first seen running, while it still is. */
  watchingSince: Schema.NullOr(Schema.String),
  /** Uses of the same path that worked since then. Counting stops once they prove the fix. */
  successes: Schema.Int,
});

/**
 * `state` is `recorded`, `pr_open`, `merged_waiting_install`, `installed_watching`,
 * `verified_installed`, `unproven` (watched for long without enough real use), `regressed` (it
 * returned on a build with the fix, and a newer incident took over) or `dismissed`.
 */
const ErrorDeskIncident = Schema.Struct({
  incidentId: Schema.String,
  fingerprint: Schema.String,
  episode: Schema.Int,
  source: Schema.String,
  subsystem: Schema.String,
  stage: Schema.String,
  code: Schema.String,
  driverOrPlatform: Schema.String,
  verdict: Schema.String,
  state: Schema.String,
  occurrenceCount: Schema.Int,
  firstSeenAt: Schema.String,
  lastSeenAt: Schema.String,
  prUrl: Schema.NullOr(Schema.String),
  priorIncidentId: Schema.NullOr(Schema.String),
  /** The newest redacted text anyone reported. Missing from older servers. */
  latestSummary: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Null when none was started. Missing when the server cannot start fixers. */
  fixer: Schema.optionalKey(Schema.NullOr(ErrorDeskFixer)),
  /** Present once a merged fix was named. Older servers never send it. */
  fix: Schema.optionalKey(ErrorDeskFix),
});
export type ErrorDeskIncident = typeof ErrorDeskIncident.Type;

const ErrorDeskOccurrence = Schema.Struct({
  occurredAt: Schema.String,
  installedVersion: Schema.String,
  installedSha: Schema.NullOr(Schema.String),
  deliveryCertainty: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(Schema.String),
  runId: Schema.NullOr(Schema.String),
  summary: Schema.NullOr(Schema.String),
});

export const ERROR_DESK_REPORT_MAX_LENGTH = 4_000;
const ReportSummary = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(ERROR_DESK_REPORT_MAX_LENGTH),
);

export const ErrorDeskRequest = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("list"),
    includeDismissed: Schema.Boolean,
    limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: ERROR_DESK_LIST_MAX })),
  }),
  Schema.Struct({ action: Schema.Literal("show"), incidentId: ErrorDeskIncidentId }),
  /** Answers with the exact text a report would save. Nothing is saved. */
  Schema.Struct({ action: Schema.Literal("preview-report"), summary: ReportSummary }),
  Schema.Struct({
    action: Schema.Literal("report"),
    /** The same ID records once, so a caller can retry. */
    requestId: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._:-]{1,128}$/u)),
    summary: ReportSummary,
    code: Schema.optionalKey(ErrorDeskCode),
    /** The thread the report comes from. Desk threads are refused. */
    threadId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4_096))),
  }),
  Schema.Struct({
    action: Schema.Literal("link-pr"),
    incidentId: ErrorDeskIncidentId,
    prUrl: PullRequestUrl,
    /** The commit on main that holds the fix, once the pull request has merged. */
    mergedSha: Schema.optionalKey(ErrorDeskCommit),
  }),
  Schema.Struct({ action: Schema.Literal("dismiss"), incidentId: ErrorDeskIncidentId }),
  /** Starts one thread that tries one fix. A repeat of an unconfirmed start finishes that start. */
  Schema.Struct({
    action: Schema.Literal("start"),
    incidentId: ErrorDeskIncidentId,
    /** The thread the command came from. Desk threads are refused. */
    threadId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4_096))),
  }),
  Schema.Struct({ action: Schema.Literal("status") }),
]);
export type ErrorDeskRequest = typeof ErrorDeskRequest.Type;

const ErrorDeskStatus = Schema.Struct({
  mode: ErrorDeskMode,
  /** False until the collector has saved its first position, and while recording is off. */
  collecting: Schema.Boolean,
  /** Saved events the collector has not read yet, including those inside the retry wait. */
  eventsBehind: Schema.Int,
  lastCheckedAt: Schema.NullOr(Schema.String),
  /** The desk's own trouble. It never becomes an incident. */
  lastFailure: Schema.NullOr(Schema.Struct({ at: Schema.String, reason: Schema.String })),
  openIncidents: Schema.Int,
  occurrences: Schema.Int,
});
export type ErrorDeskStatus = typeof ErrorDeskStatus.Type;

/** One shape for every action; each fills the field it answers with. */
export const ErrorDeskResponse = Schema.Struct({
  incidents: Schema.optionalKey(Schema.Array(ErrorDeskIncident)),
  incident: Schema.optionalKey(ErrorDeskIncident),
  occurrences: Schema.optionalKey(Schema.Array(ErrorDeskOccurrence)),
  status: Schema.optionalKey(ErrorDeskStatus),
  /** What a report would save. */
  preview: Schema.optionalKey(Schema.String),
  /** Something worth knowing about a change that still succeeded. */
  notice: Schema.optionalKey(Schema.String),
});
export type ErrorDeskResponse = typeof ErrorDeskResponse.Type;

export const ErrorDeskFailure = Schema.Struct({
  code: Schema.String,
  message: Schema.String,
  /** The fixer or pull request that already covers the incident. */
  threadId: Schema.optionalKey(Schema.String),
  prUrl: Schema.optionalKey(Schema.String),
});
export type ErrorDeskFailure = typeof ErrorDeskFailure.Type;

const ERROR_DESK_MAX_LOSSES = 64;
/**
 * Captures that a desktop lost for threads of this server. Codes this server does not know are
 * accepted, so a newer desktop does not send the same report forever.
 */
export const SuperwhisperLossReport = Schema.Struct({
  losses: Schema.Array(
    Schema.Struct({
      /** Names the capture, so sending it again counts once. */
      captureId: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{1,128}$/u)),
      threadId: Schema.NullOr(Schema.String.check(Schema.isMaxLength(4_096))),
      failureCode: ErrorDeskCode,
      phase: ErrorDeskCode,
      hadAudio: Schema.Boolean,
      ageMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
      deliveryId: Schema.NullOr(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{1,128}$/u))),
      appVersion: Schema.NullOr(Schema.String.check(Schema.isPattern(/^[0-9A-Za-z.+-]{1,64}$/u))),
    }),
  ).check(Schema.isMaxLength(ERROR_DESK_MAX_LOSSES)),
});
export type SuperwhisperLossReport = typeof SuperwhisperLossReport.Type;
