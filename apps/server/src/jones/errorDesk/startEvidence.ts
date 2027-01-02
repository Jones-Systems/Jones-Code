// SQL shared by the collectors. Each fragment reads through an index for the aliased row.

// Codex records a turn before it has accepted the prompt and fills in the native ID once it has.
// A refused start can also leave a turn behind, and the refusal proves nothing was sent.
/** The provider took the prompt of this `turn`. */
export const ACCEPTED_TURN = `(
  turn.status = 'completed'
  OR json_extract(turn.payload_json, '$.nativeTurnRef') IS NOT NULL
  OR (
    SELECT json_extract(provider.payload_json, '$.driver')
    FROM orchestration_v2_projection_provider_threads provider
    WHERE provider.provider_thread_id = turn.provider_thread_id
  ) IS NOT 'codex'
) AND NOT EXISTS (
  SELECT 1 FROM jones_refused_starts refused
  WHERE refused.thread_id = turn.thread_id AND refused.attempt_id = turn.run_attempt_id
)`;

/** Whether the run with this alias ever reached its provider. */
export const beganRun = (alias: string) => `(
  ${alias}.status = 'completed'
  OR EXISTS (
    SELECT 1
    FROM orchestration_v2_projection_run_attempts attempt
    JOIN orchestration_v2_projection_provider_turns turn
      ON turn.run_attempt_id = attempt.attempt_id
    WHERE attempt.run_id = ${alias}.run_id AND ${ACCEPTED_TURN}
  )
)`;

/**
 * Whether `run` is the thread's first since its provider or account changed: the last run that
 * began before it used another one. Runs that never began are passed over, so retries of a failed
 * first start still belong to the switch. Runs outlive the switch event, which upstream can prune.
 */
export const FIRST_RUN_AFTER_SWITCH = `coalesce((
  SELECT json_extract(previous.payload_json, '$.providerInstanceId')
    <> json_extract(run.payload_json, '$.providerInstanceId')
  FROM orchestration_v2_projection_runs previous
  WHERE previous.thread_id = run.thread_id AND previous.ordinal < run.ordinal
    AND ${beganRun("previous")}
  ORDER BY previous.ordinal DESC LIMIT 1
), 0)`;
