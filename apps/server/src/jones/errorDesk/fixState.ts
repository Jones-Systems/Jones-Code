import type { ErrorDeskIncident } from "@t3tools/contracts/jones/errorDesk";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type * as SqlClient from "effect/sql/SqlClient";

import type { JonesSourceRelation } from "../updates/sourceRelation.ts";
import { FIRST_RUN_AFTER_SWITCH } from "./startEvidence.ts";
import type { ErrorDeskStore, Installed, RecordedOccurrence } from "./store.ts";

/** Uses that must work on a build with the fix before it counts as verified. */
const PROVING_SUCCESSES = 10;
/** A path used rarely, such as a switch, is also verified by this long and one success. */
const RARE_PATH_WATCH = Duration.hours(72);
/** Without enough real use by now, nothing was shown either way. */
const LONGEST_WATCH = Duration.days(14);

/** Commit comparisons asked for in one pass, and the wait after one without an answer. */
const LOOKUPS_PER_PASS = 4;
const LOOKUP_RETRY = Duration.hours(1);
const WINDOW_EVENTS = 2_000;
const MAX_WINDOWS = 25;

interface FixRow {
  readonly incident_id: string;
  readonly source: string;
  readonly subsystem: string;
  readonly stage: string;
  readonly driver_or_platform: string;
  readonly state: string;
  readonly merged_sha: string;
  readonly watching_since: string | null;
  readonly success_sequence: number | null;
  readonly contains_fix: number | null;
}

interface FixProgress {
  readonly incident_id: string;
  readonly merged_sha: string;
  readonly watching_since: string | null;
  readonly successes: number;
}

/** Checkout steps that only run for a launch into a new worktree. */
const WORKTREE_STAGES: ReadonlySet<string> = new Set([
  "prepare_provision_worktree",
  "prepare_run_setup_script",
]);

/** Exported so a test can check that counting uses indexes only. */
export const SUCCESSFUL_RUNS_SQL = `
  SELECT DISTINCT run.run_id
  FROM orchestration_events event
  JOIN orchestration_v2_projection_runs run
    ON run.run_id = CASE WHEN json_valid(event.payload_json)
      THEN json_extract(event.payload_json, '$.id') END
  LEFT JOIN orchestration_v2_projection_provider_threads provider
    ON provider.provider_thread_id = run.provider_thread_id
  WHERE event.sequence > ?1 AND event.sequence <= ?2
    AND event.application_event_version = 2 AND event.aggregate_kind = 'thread'
    AND event.event_type = 'run.updated'
    AND +run.status = 'completed' AND json_extract(run.payload_json, '$.startedAt') >= ?3
    AND (?4 = 'none' OR json_extract(provider.payload_json, '$.driver') = ?4)
    AND CASE ?5
      WHEN 'workspace' THEN CASE json_extract(run.payload_json, '$.workspacePreparation.type')
        WHEN 'worktree' THEN 1 ELSE ?7 = 0
          AND json_extract(run.payload_json, '$.workspacePreparation') IS NOT NULL END
      WHEN 'codex_failover' THEN EXISTS (
        SELECT 1 FROM jones_codex_failover_steps step
        WHERE step.continue_message_id = json_extract(run.payload_json, '$.userMessageId')
      )
      ELSE ?6 <> 'provider_switch' OR ${FIRST_RUN_AFTER_SWITCH} END
`;

/**
 * Follows a merged fix until real use shows that it works. A fix counts only on a build that
 * contains its commit, and silence proves nothing.
 */
export const makeFixTracker = (
  sql: SqlClient.SqlClient,
  store: ErrorDeskStore,
  input: {
    readonly installed: Installed;
    readonly serverStartedAt: string;
    readonly relation: JonesSourceRelation["Service"]["relation"];
  },
) => {
  const { installed } = input;
  const build = installed.installedSha;
  // When this build began being watched: the server's start, or the last time recording was off.
  const runningSince = Ref.makeUnsafe(input.serverStartedAt);
  const unanswered = new Map<string, DateTime.Utc>();

  const noteBuild = Effect.fn("ErrorDesk.noteBuild")(function* () {
    const since = yield* Ref.get(runningSince);
    yield* sql`INSERT OR IGNORE INTO jones_error_desk_builds (started_at, version, sha)
      SELECT ${since}, ${installed.installedVersion}, ${build}
      WHERE NOT EXISTS (
        SELECT 1 FROM (
          SELECT version, sha FROM jones_error_desk_builds ORDER BY started_at DESC LIMIT 1
        ) WHERE version = ${installed.installedVersion} AND sha IS ${build}
      )`;
  });

  /** Saves a collected failure under the build that was running when it happened. */
  const record = Effect.fn("ErrorDesk.recordUnderBuild")(function* (input: RecordedOccurrence) {
    const [running] = yield* sql<{ readonly version: string; readonly sha: string | null }>`
      SELECT version, sha FROM jones_error_desk_builds
      WHERE started_at <= ${input.occurredAt} ORDER BY started_at DESC LIMIT 1`;
    return yield* store.record({
      ...input,
      installedVersion: running?.version ?? "unknown",
      installedSha: running?.sha ?? null,
    });
  });

  const clearProgress = Effect.fn("ErrorDesk.clearFixProgress")(function* (incidentId: string) {
    yield* sql`DELETE FROM jones_error_desk_fix_successes WHERE incident_id = ${incidentId}`;
    yield* sql`UPDATE jones_error_desk_fixes SET watching_since = NULL, success_sequence = NULL
      WHERE incident_id = ${incidentId}`;
  });

  const moveTo = Effect.fn("ErrorDesk.moveFix")(function* (incidentId: string, state: string) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`UPDATE jones_error_desk_incidents SET state = ${state}, state_changed_at = ${now}
      WHERE incident_id = ${incidentId}`;
  });

  const waitAgain = (incidentId: string) =>
    sql.withTransaction(
      clearProgress(incidentId).pipe(Effect.andThen(moveTo(incidentId, "merged_waiting_install"))),
    );

  /** Notes the pull request for an incident and, once it has merged, the commit that fixed it. */
  const link = Effect.fn("ErrorDesk.linkFix")(function* (
    incidentId: string,
    prUrl: string,
    mergedSha: string | undefined,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const before = yield* store.find(incidentId);
        if (before === undefined || before.state === "dismissed" || before.state === "regressed")
          return before;
        const [fix] = yield* sql<{ readonly merged_sha: string }>`
          SELECT merged_sha FROM jones_error_desk_fixes WHERE incident_id = ${incidentId}`;
        // Naming the same fix again must not throw away what it has already shown.
        const same =
          fix !== undefined &&
          (mergedSha === undefined
            ? before.prUrl === prUrl
            : mergedSha === fix.merged_sha && before.state !== "unproven");
        if (!same) {
          yield* clearProgress(incidentId);
          yield* sql`DELETE FROM jones_error_desk_fixes WHERE incident_id = ${incidentId}`;
          yield* store.setState(incidentId, { state: "pr_open", prUrl });
          if (mergedSha !== undefined) {
            yield* sql`INSERT INTO jones_error_desk_fixes (incident_id, merged_sha)
              VALUES (${incidentId}, ${mergedSha})`;
            yield* moveTo(incidentId, "merged_waiting_install");
          }
        } else
          yield* sql`UPDATE jones_error_desk_incidents SET pr_url = ${prUrl}
            WHERE incident_id = ${incidentId}`;
        return yield* store.find(incidentId);
      }),
    );
  });

  /** Asks once for each build that matters whether it contains the fix, and keeps the answer. */
  const compareBuilds = Effect.fn("ErrorDesk.compareBuilds")(function* () {
    const pairs = yield* sql<{ readonly merged_sha: string; readonly build_sha: string }>`
      SELECT DISTINCT fix.merged_sha, seen.build_sha FROM jones_error_desk_fixes fix
      JOIN jones_error_desk_incidents incident ON incident.incident_id = fix.incident_id
      JOIN (
        SELECT incident_id, installed_sha AS build_sha FROM jones_error_desk_occurrences
        WHERE installed_sha IS NOT NULL
          AND incident_id IN (SELECT incident_id FROM jones_error_desk_fixes)
        UNION
        SELECT incident_id, ${build} FROM jones_error_desk_fixes WHERE ${build} IS NOT NULL
      ) seen ON seen.incident_id = fix.incident_id
      WHERE incident.state NOT IN ('dismissed', 'regressed')
        AND NOT EXISTS (
          SELECT 1 FROM jones_error_desk_fix_builds known
          WHERE known.merged_sha = fix.merged_sha AND known.build_sha = seen.build_sha
        )
      ORDER BY seen.build_sha = ${build} DESC`;
    const now = yield* DateTime.now;
    const due = pairs.filter((pair) => {
      const until = unanswered.get(`${pair.merged_sha}:${pair.build_sha}`);
      return until === undefined || DateTime.isLessThan(until, now);
    });
    for (const pair of due.slice(0, LOOKUPS_PER_PASS)) {
      const key = `${pair.merged_sha}:${pair.build_sha}`;
      const { relation } = yield* input.relation({ base: pair.merged_sha, head: pair.build_sha });
      if (relation === "unknown") {
        unanswered.set(key, DateTime.addDuration(now, LOOKUP_RETRY));
        continue;
      }
      unanswered.delete(key);
      const contains = relation === "ahead" || relation === "identical" ? 1 : 0;
      yield* sql`INSERT OR IGNORE INTO jones_error_desk_fix_builds
        (merged_sha, build_sha, contains_fix)
        VALUES (${pair.merged_sha}, ${pair.build_sha}, ${contains})`;
    }
  });

  const FAILED_WITH_FIX = sql`
    SELECT seen.occurrence_id FROM jones_error_desk_occurrences seen
    JOIN jones_error_desk_fixes fix ON fix.incident_id = seen.incident_id
    JOIN jones_error_desk_fix_builds known
      ON known.merged_sha = fix.merged_sha AND known.build_sha = seen.installed_sha
    WHERE seen.incident_id = incident.incident_id AND known.contains_fix = 1`;

  /** Moves failures seen on a build with the fix to a new incident, which a person must look at. */
  const reopen = Effect.fn("ErrorDesk.reopenRegressed")(function* () {
    const returned = yield* sql<{
      readonly incident_id: string;
      readonly fingerprint: string;
      readonly episode_seq: number;
    }>`SELECT incident.incident_id, incident.fingerprint, incident.episode_seq
      FROM jones_error_desk_incidents incident
      WHERE incident.incident_id IN (SELECT incident_id FROM jones_error_desk_fixes)
        AND incident.state NOT IN ('dismissed', 'regressed') AND EXISTS (${FAILED_WITH_FIX})`;
    for (const prior of returned) {
      const next = `err-${prior.fingerprint.slice(0, 12)}-${prior.episode_seq + 1}`;
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* moveTo(prior.incident_id, "regressed");
          yield* sql`INSERT INTO jones_error_desk_incidents
            (incident_id, fingerprint, episode_seq, repo, source, subsystem, stage, code,
              driver_or_platform, verdict, state, occurrence_count, first_seen_at, last_seen_at,
              state_changed_at, pr_url, prior_incident_id)
            SELECT ${next}, fingerprint, episode_seq + 1, repo, source, subsystem, stage, code,
              driver_or_platform, 'needs_owner', 'recorded', 0, first_seen_at, last_seen_at,
              ${now}, NULL, incident_id
            FROM jones_error_desk_incidents WHERE incident_id = ${prior.incident_id}`;
          yield* sql`UPDATE jones_error_desk_occurrences SET incident_id = ${next}
            WHERE occurrence_id IN (
              SELECT moved.occurrence_id FROM jones_error_desk_incidents incident
              JOIN jones_error_desk_occurrences moved
                ON moved.incident_id = incident.incident_id
              WHERE incident.incident_id = ${prior.incident_id}
                AND moved.occurrence_id IN (${FAILED_WITH_FIX})
            )`;
          for (const incidentId of [prior.incident_id, next])
            yield* sql`UPDATE jones_error_desk_incidents SET
                (occurrence_count, first_seen_at, last_seen_at) = (
                  SELECT count(*), coalesce(min(occurred_at), first_seen_at),
                    coalesce(max(occurred_at), last_seen_at)
                  FROM jones_error_desk_occurrences WHERE incident_id = ${incidentId}
                )
              WHERE incident_id = ${incidentId}`;
        }),
      );
    }
  });

  /** Counts finished runs that used the path that had failed, each once. */
  const countSuccesses = Effect.fn("ErrorDesk.countFixSuccesses")(function* (
    fix: FixRow & { readonly watching_since: string; readonly success_sequence: number },
  ) {
    // Nothing tells which use of the app a person's report was about.
    if (fix.source === "manual") return 0;
    const counted = sql<{ readonly successes: number }>`SELECT count(*) AS successes
      FROM jones_error_desk_fix_successes WHERE incident_id = ${fix.incident_id}`.pipe(
      Effect.map((rows) => rows[0]!.successes),
    );
    const [log] = yield* sql<{ readonly head: number | null }>`
      SELECT max(sequence) AS head FROM orchestration_events`;
    const head = log?.head ?? 0;
    let after = fix.success_sequence;
    let successes = yield* counted;
    for (
      let window = 0;
      window < MAX_WINDOWS && after < head && successes < PROVING_SUCCESSES;
      window++
    ) {
      const through = Math.min(after + WINDOW_EVENTS, head);
      const runs = yield* sql
        .unsafe<{ readonly run_id: string }>(SUCCESSFUL_RUNS_SQL, [
          after,
          through,
          fix.watching_since,
          fix.driver_or_platform,
          fix.subsystem,
          fix.source,
          WORKTREE_STAGES.has(fix.stage) ? 1 : 0,
        ])
        .pipe(NodeSqliteClient.readOnly);
      for (const run of runs)
        yield* sql`INSERT OR IGNORE INTO jones_error_desk_fix_successes (incident_id, run_id)
          VALUES (${fix.incident_id}, ${run.run_id})`;
      yield* sql`UPDATE jones_error_desk_fixes SET success_sequence = ${through}
        WHERE incident_id = ${fix.incident_id}`;
      after = through;
      successes = yield* counted;
      yield* Effect.yieldNow;
    }
    return successes;
  });

  const follow = Effect.fn("ErrorDesk.followFix")(function* (fix: FixRow) {
    const { incident_id, watching_since, success_sequence } = fix;
    // No answer yet about this build, so nothing it does can count for or against the fix.
    if (fix.contains_fix === null) return;
    if (fix.contains_fix === 0) {
      if (watching_since === null) return;
      // An older build was put back.
      return yield* waitAgain(incident_id);
    }
    const now = yield* DateTime.now;
    if (watching_since === null || success_sequence === null) {
      return yield* sql.withTransaction(
        sql`UPDATE jones_error_desk_fixes SET watching_since = ${DateTime.formatIso(now)},
            success_sequence = (SELECT coalesce(max(sequence), 0) FROM orchestration_events)
          WHERE incident_id = ${incident_id}`.pipe(
          Effect.andThen(moveTo(incident_id, "installed_watching")),
        ),
      );
    }
    const successes = yield* countSuccesses({ ...fix, watching_since, success_sequence });
    const watched = DateTime.distance(DateTime.makeUnsafe(watching_since), now);
    const rare = fix.source === "provider_switch";
    if (
      successes >= PROVING_SUCCESSES ||
      (rare && successes > 0 && Duration.isGreaterThanOrEqualTo(watched, RARE_PATH_WATCH))
    )
      return yield* moveTo(incident_id, "verified_installed");
    if (Duration.isGreaterThanOrEqualTo(watched, LONGEST_WATCH))
      yield* moveTo(incident_id, "unproven");
  });

  return {
    noteBuild,
    record,
    link,
    /** Runs after new failures are saved, so a repeat is seen before its fix is judged. */
    advance: Effect.fn("ErrorDesk.advanceFixes")(function* () {
      yield* compareBuilds();
      yield* reopen();
      const fixes = yield* sql<FixRow>`SELECT fix.*, incident.source, incident.subsystem,
          incident.stage, incident.driver_or_platform, incident.state, known.contains_fix
        FROM jones_error_desk_fixes fix
        JOIN jones_error_desk_incidents incident ON incident.incident_id = fix.incident_id
        LEFT JOIN jones_error_desk_fix_builds known
          ON known.merged_sha = fix.merged_sha AND known.build_sha = ${build}
        WHERE incident.state IN ('merged_waiting_install', 'installed_watching')`;
      for (const fix of fixes) yield* follow(fix);
    }),
    /** Repeats go unseen while recording is off, so a watch starts again afterwards. */
    pause: Effect.fn("ErrorDesk.pauseFixes")(function* () {
      yield* Ref.set(runningSince, DateTime.formatIso(yield* DateTime.now));
      yield* sql`DELETE FROM jones_error_desk_builds`;
      const watched = yield* sql<{ readonly incident_id: string }>`
        SELECT incident_id FROM jones_error_desk_incidents WHERE state = 'installed_watching'`;
      for (const { incident_id } of watched) yield* waitAgain(incident_id);
    }),
    /** Adds what is known about each incident's fix. */
    describe: Effect.fn("ErrorDesk.describeFixes")(function* (
      incidents: ReadonlyArray<ErrorDeskIncident>,
    ) {
      if (incidents.length === 0) return incidents;
      const fixes = yield* sql<FixProgress>`SELECT incident_id, merged_sha, watching_since,
          (SELECT count(*) FROM jones_error_desk_fix_successes success
            WHERE success.incident_id = fix.incident_id) AS successes
        FROM jones_error_desk_fixes fix
        WHERE ${sql.in(
          "incident_id",
          incidents.map((incident) => incident.incidentId),
        )}`;
      const byIncident = new Map(fixes.map((fix) => [fix.incident_id, fix]));
      return incidents.map((incident): ErrorDeskIncident => {
        const fix = byIncident.get(incident.incidentId);
        return fix === undefined
          ? incident
          : {
              ...incident,
              fix: {
                mergedSha: fix.merged_sha,
                watchingSince: fix.watching_since,
                successes: fix.successes,
              },
            };
      });
    }),
  };
};
