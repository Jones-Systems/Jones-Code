import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "../baseSchemas.ts";

/**
 * `t3 app profile` asks the running desktop app, over its private local control
 * socket, to record a CPU profile of the main window. A desktop app without this
 * request answers with a `DesktopAppActivationFailure` whose code is `invalid-request`.
 */
export const JONES_RENDERER_PROFILE_VERSION = 1 as const;
export const JONES_RENDERER_PROFILE_MIN_MS = 1_000;
export const JONES_RENDERER_PROFILE_DEFAULT_MS = 10_000;
export const JONES_RENDERER_PROFILE_MAX_MS = 60_000;
/** Time beyond the requested duration that the desktop app may take before it gives up. */
export const JONES_RENDERER_PROFILE_GRACE_MS = 15_000;

export const JonesRendererProfileRequest = Schema.Struct({
  version: Schema.Literal(JONES_RENDERER_PROFILE_VERSION),
  requestId: TrimmedNonEmptyString,
  type: Schema.Literal("jones-renderer-profile"),
  durationMs: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(JONES_RENDERER_PROFILE_MIN_MS),
    Schema.isLessThanOrEqualTo(JONES_RENDERER_PROFILE_MAX_MS),
  ),
});
export type JonesRendererProfileRequest = typeof JonesRendererProfileRequest.Type;

/** Main-thread time in the recorded window, from Chromium's own counters. */
export const JonesRendererProfileMainThread = Schema.Struct({
  windowMs: Schema.Number,
  taskMs: Schema.Number,
  scriptMs: Schema.Number,
  layoutMs: Schema.Number,
  styleMs: Schema.Number,
});
export type JonesRendererProfileMainThread = typeof JonesRendererProfileMainThread.Type;

/** Tasks of 50 ms or more that finished in the recorded window. */
export const JonesRendererProfileLongTasks = Schema.Struct({
  count: Schema.Int,
  longestMs: Schema.Number,
  totalMs: Schema.Number,
});
export type JonesRendererProfileLongTasks = typeof JonesRendererProfileLongTasks.Type;

export const JonesRendererProfileErrorCode = Schema.Literals([
  "window-unavailable",
  "busy",
  "debugger-in-use",
  "interrupted",
  "timeout",
  "failed",
]);
export type JonesRendererProfileErrorCode = typeof JonesRendererProfileErrorCode.Type;

export const JonesRendererProfileResponse = Schema.Union([
  Schema.Struct({
    version: Schema.Literal(JONES_RENDERER_PROFILE_VERSION),
    requestId: TrimmedNonEmptyString,
    ok: Schema.Literal(true),
    path: TrimmedNonEmptyString,
    appVersion: Schema.String,
    /** Null when Chromium did not report the counter or the page did not answer in time. */
    mainThread: Schema.NullOr(JonesRendererProfileMainThread),
    longTasks: Schema.NullOr(JonesRendererProfileLongTasks),
  }),
  Schema.Struct({
    version: Schema.Literal(JONES_RENDERER_PROFILE_VERSION),
    requestId: TrimmedNonEmptyString,
    ok: Schema.Literal(false),
    code: JonesRendererProfileErrorCode,
    message: TrimmedNonEmptyString,
  }),
]);
export type JonesRendererProfileResponse = typeof JonesRendererProfileResponse.Type;

const CallFrame = Schema.Struct({
  functionName: Schema.String,
  scriptId: Schema.String,
  url: Schema.String,
  lineNumber: Schema.Number,
  columnNumber: Schema.Number,
});

/** V8's CPU profile, limited to call frames and timings: the contents of a `.cpuprofile` file. */
export const JonesCpuProfile = Schema.Struct({
  nodes: Schema.Array(
    Schema.Struct({
      id: Schema.Int,
      callFrame: CallFrame,
      hitCount: Schema.optionalKey(Schema.Number),
      children: Schema.optionalKey(Schema.Array(Schema.Int)),
    }),
  ),
  startTime: Schema.Number,
  endTime: Schema.Number,
  samples: Schema.Array(Schema.Int),
  timeDeltas: Schema.Array(Schema.Number),
});
export type JonesCpuProfile = typeof JonesCpuProfile.Type;
