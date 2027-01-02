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
});

export const makeStore = (sql: SqlClient.SqlClient) => {
  const find = Effect.fn("ErrorDeskStore.find")(function* (incidentId: string) {
    const rows = yield* sql<IncidentRow>`
      SELECT * FROM jones_error_desk_incidents WHERE incident_id = ${incidentId}`;
    return rows[0] === undefined ? undefined : toIncident(rows[0]);
  });

  const findByOperation = Effect.fn("ErrorDeskStore.findByOperation")(function* (
    environmentId: string,
    source: string,
    operationId: string,
  ) {
    const rows = yield* sql<IncidentRow>`SELECT incident.* FROM jones_error_desk_occurrences seen
      JOIN jones_error_desk_incidents incident ON incident.incident_id = seen.incident_id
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
        const [last] = yield* sql<IncidentRow>`SELECT * FROM jones_error_desk_incidents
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
    list: Effect.fn("ErrorDeskStore.list")(function* (input: {
      readonly includeDismissed: boolean;
      readonly limit: number;
    }) {
      const rows = yield* sql<IncidentRow>`SELECT * FROM jones_error_desk_incidents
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
