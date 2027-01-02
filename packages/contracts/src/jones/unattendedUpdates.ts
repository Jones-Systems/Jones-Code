import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * Overnight installs nobody has to confirm. Off by default and set per server: a laptop installs
 * the newest available build, and a host that follows a laptop may use the overnight rules for the
 * build it follows. The window is wall-clock time in an explicit zone, because a server's own
 * clock is often UTC.
 */
export const DEFAULT_UNATTENDED_UPDATES = {
  enabled: false,
  windowStart: "01:00",
  windowEnd: "05:00",
  timeZone: null,
} as const;

/** Saved values stay readable whatever they hold; an unusable window closes instead of failing. */
export const UnattendedUpdatesSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_UNATTENDED_UPDATES.enabled)),
  ),
  windowStart: Schema.String.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_UNATTENDED_UPDATES.windowStart)),
  ),
  windowEnd: Schema.String.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_UNATTENDED_UPDATES.windowEnd)),
  ),
  /** Null until someone chooses a zone. Nothing installs unattended without one. */
  timeZone: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_UNATTENDED_UPDATES.timeZone)),
  ),
}).pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_UNATTENDED_UPDATES)));
export type UnattendedUpdatesSettings = typeof UnattendedUpdatesSettings.Type;

const WindowTime = Schema.String.check(Schema.isPattern(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/u));
const TimeZoneName = Schema.String.check(
  Schema.isMaxLength(64),
  Schema.makeFilter((zone) => Option.isSome(DateTime.zoneMakeNamed(zone)), {
    expected: "an IANA time zone name such as America/Detroit",
  }),
);

/** A patch may name only the fields it changes. */
export const UnattendedUpdatesSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  windowStart: Schema.optionalKey(WindowTime),
  windowEnd: Schema.optionalKey(WindowTime),
  timeZone: Schema.optionalKey(Schema.NullOr(TimeZoneName)),
});
export type UnattendedUpdatesSettingsPatch = typeof UnattendedUpdatesSettingsPatch.Type;

/** A lowercase slug. The list is open, so a later version's code still reads here. */
const UnattendedCode = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/u));
const UnattendedReason = Schema.String.check(Schema.isMaxLength(600));
const SourceSha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u));

/** One reason nothing was installed, with the first and last time it held in that window. */
export const UnattendedUpdateSkip = Schema.Struct({
  code: UnattendedCode,
  reason: UnattendedReason,
  firstAt: Schema.String,
  lastAt: Schema.String,
});
export type UnattendedUpdateSkip = typeof UnattendedUpdateSkip.Type;

/** A build gets one unattended attempt, whatever became of it. */
export const UnattendedUpdateAttempt = Schema.Struct({
  sourceSha: SourceSha,
  attemptedAt: Schema.String,
  outcome: Schema.Literals(["started", "installed", "not-installed"]),
  reason: Schema.optionalKey(UnattendedReason),
});
export type UnattendedUpdateAttempt = typeof UnattendedUpdateAttempt.Type;

/** What `t3_install_status` reports, so a scheduled morning check can explain the night. */
export const UnattendedUpdatesStatus = Schema.Struct({
  enabled: Schema.Boolean,
  windowStart: Schema.String,
  windowEnd: Schema.String,
  timeZone: Schema.NullOr(Schema.String),
  /** The most recent window this server was awake in, and every skip reason seen in it. */
  window: Schema.optionalKey(
    Schema.Struct({
      startsAt: Schema.String,
      endsAt: Schema.String,
      skips: Schema.Array(UnattendedUpdateSkip).check(Schema.isMaxLength(20)),
    }),
  ),
  attempts: Schema.Array(UnattendedUpdateAttempt).check(Schema.isMaxLength(20)),
});
export type UnattendedUpdatesStatus = typeof UnattendedUpdatesStatus.Type;
