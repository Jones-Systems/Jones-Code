import type {
  ErrorDeskDeliveryCertainty,
  ErrorDeskIncident,
  ErrorDeskVerdict,
} from "@t3tools/contracts/jones/errorDesk";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { type FaultClass, faultFingerprint, faultRepo } from "./fingerprint.ts";

const REPEAT_WINDOW = Duration.hours(24);
const SHOWN_OCCURRENCES = 20;

export interface Installed {
  readonly environmentId: string;
  readonly installedVersion: string;
  readonly installedSha: string | null;
}

export interface RecordedOccurrence extends FaultClass, Installed {
  readonly verdict: ErrorDeskVerdict;
  /** Names the one real failure, so reading it again adds nothing. */
  readonly operationId: string;
  readonly deliveryCertainty: ErrorDeskDeliveryCertainty | null;
  readonly threadId: string | null;
  readonly runId: string | null;
  readonly summary: string | null;
  readonly occurredAt: string;
  readonly faultAfterRuns?: number | undefined;
}

interface IncidentRow {
  readonly incident_id: string;
  readonly fingerprint: string;
  readonly episode_seq: number;
  readonly source: string;
  readonly subsystem: string;
  readonly stage: string;
  readonly code: string;
  readonly driver_or_platform: string;
  readonly verdict: string;
  readonly state: string;
  readonly occurrence_count: number;
  readonly first_seen_at: string;
  readonly last_seen_at: string;
  readonly pr_url: string | null;
  readonly prior_incident_id: string | null;
  readonly latest_summary: string | null;
  readonly fixer_thread_id: string | null;
  readonly fixer_started_at: string | null;
  readonly fixer_state: string;
}

const toIncident = (row: IncidentRow): ErrorDeskIncident => ({
  incidentId: row.incident_id,
  fingerprint: row.fingerprint,
  episode: row.episode_seq,
  source: row.source,
  subsystem: row.subsystem,
  stage: row.stage,
  code: row.code,
  driverOrPlatform: row.driver_or_platform,
  verdict: row.verdict,
  state: row.state,
  occurrenceCount: row.occurrence_count,
  firstSeenAt: row.first_seen_at,
  lastSeenAt: row.last_seen_at,
  prUrl: row.pr_url,
  priorIncidentId: row.prior_incident_id,
  latestSummary: row.latest_summary,
  fixer:
    row.fixer_thread_id === null
      ? null
      : {
          threadId: row.fixer_thread_id,
          startedAt: row.fixer_started_at!,
          state: row.fixer_state,
        },
});

/** One started thread. The request stays until its launch is confirmed. */
interface FixerStart {
  readonly threadId: string;
  readonly attempt: number;
  readonly requestJson: string | null;
}

export const makeStore = (sql: SqlClient.SqlClient) => {
  /** Every incident with its latest text and fixer. A fixer's state comes from its thread. */
  const incidents = sql`(SELECT incident.*,
      (SELECT seen.redacted_summary FROM jones_error_desk_occurrences seen
        WHERE seen.incident_id = incident.incident_id AND seen.redacted_summary IS NOT NULL
        ORDER BY seen.occurred_at DESC, seen.occurrence_id DESC LIMIT 1) AS latest_summary,
      desk.thread_id AS fixer_thread_id,
      desk.created_at AS fixer_started_at,
      CASE
        WHEN desk.request_json IS NOT NULL THEN 'starting'
        WHEN thread.thread_id IS NOT NULL AND thread.deleted_at IS NULL
          AND thread.archived_at IS NULL
          AND json_extract(thread.payload_json, '$.settledOverride') IS NOT 'settled'
          THEN 'active'
        ELSE 'ended'
      END AS fixer_state
    FROM jones_error_desk_incidents incident
    LEFT JOIN jones_error_desk_threads desk ON desk.incident_id = incident.incident_id
      AND desk.attempt = (SELECT max(attempt) FROM jones_error_desk_threads started
        WHERE started.incident_id = incident.incident_id)
    LEFT JOIN orchestration_v2_projection_threads thread ON thread.thread_id = desk.thread_id)`;

  const find = Effect.fn("ErrorDeskStore.find")(function* (incidentId: string) {
    const rows = yield* sql<IncidentRow>`
      SELECT * FROM ${incidents} WHERE incident_id = ${incidentId}`;
    return rows[0] === undefined ? undefined : toIncident(rows[0]);
  });

  const findByOperation = Effect.fn("ErrorDeskStore.findByOperation")(function* (
    environmentId: string,
    source: string,
    operationId: string,
  ) {
    const rows = yield* sql<IncidentRow>`SELECT incident.* FROM jones_error_desk_occurrences seen
      JOIN ${incidents} incident ON incident.incident_id = seen.incident_id
      WHERE seen.environment_id = ${environmentId} AND seen.source = ${source}
        AND seen.operation_id = ${operationId}`;
    return rows[0] === undefined ? undefined : toIncident(rows[0]);
  });

  /**
   * Counts one failure on the open incident for its fault, opening the next episode when there is
   * none. Returns the incident, or undefined when this failure was already counted.
   */
  const record = Effect.fn("ErrorDeskStore.record")(function* (input: RecordedOccurrence) {
    const fingerprint = faultFingerprint(input);
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const seen = yield* sql`SELECT 1 FROM jones_error_desk_occurrences
          WHERE environment_id = ${input.environmentId} AND source = ${input.source}
            AND operation_id = ${input.operationId}`;
        if (seen.length > 0) return undefined;
        const [last] = yield* sql<IncidentRow>`SELECT * FROM ${incidents}
          WHERE fingerprint = ${fingerprint} ORDER BY episode_seq DESC LIMIT 1`;
        let incidentId = last?.incident_id;
        if (last === undefined || last.state === "dismissed") {
          const episode = (last?.episode_seq ?? 0) + 1;
          incidentId = `err-${fingerprint.slice(0, 12)}-${episode}`;
          yield* sql`INSERT INTO jones_error_desk_incidents ${sql.insert({
            incident_id: incidentId,
            fingerprint,
            episode_seq: episode,
            repo: faultRepo,
            source: input.source,
            subsystem: input.subsystem,
            stage: input.stage,
            code: input.code,
            driver_or_platform: input.driverOrPlatform,
            verdict: input.verdict,
            state: "recorded",
            occurrence_count: 0,
            first_seen_at: input.occurredAt,
            last_seen_at: input.occurredAt,
            state_changed_at: input.occurredAt,
            pr_url: null,
            prior_incident_id: last?.incident_id ?? null,
          })}`;
        }
        yield* sql`INSERT INTO jones_error_desk_occurrences ${sql.insert({
          incident_id: incidentId!,
          environment_id: input.environmentId,
          source: input.source,
          operation_id: input.operationId,
          installed_version: input.installedVersion,
          installed_sha: input.installedSha,
          delivery_certainty: input.deliveryCertainty,
          thread_id: input.threadId,
          run_id: input.runId,
          redacted_summary: input.summary,
          occurred_at: input.occurredAt,
        })}`;
        yield* sql`UPDATE jones_error_desk_incidents SET
            occurrence_count = occurrence_count + 1,
            first_seen_at = min(first_seen_at, ${input.occurredAt}),
            last_seen_at = max(last_seen_at, ${input.occurredAt})
          WHERE incident_id = ${incidentId!}`;
        if (input.faultAfterRuns !== undefined) {
          const since = DateTime.formatIso(
            DateTime.subtractDuration(DateTime.makeUnsafe(input.occurredAt), REPEAT_WINDOW),
          );
          yield* sql`UPDATE jones_error_desk_incidents SET verdict = 'fault'
            WHERE incident_id = ${incidentId!} AND verdict = 'unknown' AND ${input.faultAfterRuns} <= (
              SELECT count(DISTINCT run_id) FROM jones_error_desk_occurrences
              WHERE incident_id = ${incidentId!} AND occurred_at > ${since}
            )`;
        }
        return yield* find(incidentId!);
      }),
    );
  });

  const setState = Effect.fn("ErrorDeskStore.setState")(function* (
    incidentId: string,
    change: { readonly state: "pr_open"; readonly prUrl: string } | { readonly state: "dismissed" },
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const prUrl = change.state === "pr_open" ? change.prUrl : null;
    // A closed incident stays closed: its fault may already have a newer episode.
    yield* sql`UPDATE jones_error_desk_incidents
      SET state = ${change.state}, state_changed_at = ${now}, pr_url = coalesce(${prUrl}, pr_url)
      WHERE incident_id = ${incidentId}
        AND (state NOT IN ('dismissed', 'regressed') OR ${change.state} = 'dismissed')`;
    return yield* find(incidentId);
  });

  return {
    record,
    find,
    findByOperation,
    setState,
    latestFixer: Effect.fn("ErrorDeskStore.latestFixer")(function* (incidentId: string) {
      const rows = yield* sql<FixerStart>`SELECT thread_id AS "threadId", attempt,
          request_json AS "requestJson"
        FROM jones_error_desk_threads WHERE incident_id = ${incidentId}
        ORDER BY attempt DESC LIMIT 1`;
      return rows[0];
    }),
    /** Saved before the launch, so nothing the thread does can come back to the desk. */
    saveFixer: Effect.fn("ErrorDeskStore.saveFixer")(function* (
      incidentId: string,
      start: FixerStart,
    ) {
      yield* sql`INSERT INTO jones_error_desk_threads ${sql.insert({
        thread_id: start.threadId,
        incident_id: incidentId,
        created_at: DateTime.formatIso(yield* DateTime.now),
        attempt: start.attempt,
        request_json: start.requestJson,
      })}`;
    }),
    confirmFixer: Effect.fn("ErrorDeskStore.confirmFixer")(function* (threadId: string) {
      yield* sql`UPDATE jones_error_desk_threads SET request_json = NULL
        WHERE thread_id = ${threadId}`;
    }),
    /** Only for a launch that is known to have changed nothing. */
    forgetFixer: Effect.fn("ErrorDeskStore.forgetFixer")(function* (threadId: string) {
      yield* sql`DELETE FROM jones_error_desk_threads WHERE thread_id = ${threadId}`;
    }),
    list: Effect.fn("ErrorDeskStore.list")(function* (input: {
      readonly includeDismissed: boolean;
      readonly limit: number;
    }) {
      const rows = yield* sql<IncidentRow>`SELECT * FROM ${incidents}
        WHERE ${input.includeDismissed ? 1 : 0} = 1 OR state NOT IN ('dismissed', 'regressed')
        ORDER BY last_seen_at DESC, incident_id LIMIT ${input.limit}`;
      return rows.map(toIncident);
    }),
    occurrences: Effect.fn("ErrorDeskStore.occurrences")(function* (incidentId: string) {
      const rows = yield* sql<{
        readonly occurred_at: string;
        readonly installed_version: string;
        readonly installed_sha: string | null;
        readonly delivery_certainty: string | null;
        readonly thread_id: string | null;
        readonly run_id: string | null;
        readonly redacted_summary: string | null;
      }>`SELECT * FROM jones_error_desk_occurrences WHERE incident_id = ${incidentId}
        ORDER BY occurred_at DESC, occurrence_id DESC LIMIT ${SHOWN_OCCURRENCES}`;
      return rows.map((row) => ({
        occurredAt: row.occurred_at,
        installedVersion: row.installed_version,
        installedSha: row.installed_sha,
        deliveryCertainty: row.delivery_certainty,
        threadId: row.thread_id,
        runId: row.run_id,
        summary: row.redacted_summary,
      }));
    }),
    totals: Effect.fn("ErrorDeskStore.totals")(function* () {
      const [row] = yield* sql<{ readonly open: number; readonly occurrences: number }>`SELECT
        (SELECT count(*) FROM jones_error_desk_incidents
          WHERE state NOT IN ('dismissed', 'regressed', 'verified_installed')) AS open,
        (SELECT count(*) FROM jones_error_desk_occurrences) AS occurrences`;
      return row!;
    }),
  };
};
export type ErrorDeskStore = ReturnType<typeof makeStore>;
