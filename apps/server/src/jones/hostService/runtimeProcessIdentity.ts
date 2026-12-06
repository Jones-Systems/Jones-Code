import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { legacyOwnerStartTimeCommand } from "../../legacyServerOwner.ts";
import type * as ProcessRunner from "../../processRunner.ts";
import type { PersistedServerRuntimeState } from "../../serverRuntimeState.ts";

export const readRuntimeProcessIdentity = Effect.fnUntraced(function* (input: {
  readonly state: PersistedServerRuntimeState;
  readonly alive: (pid: number) => boolean;
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly runner: ProcessRunner.ProcessRunner["Service"];
}) {
  const { pid, startedAt } = input.state;
  if (!input.alive(pid)) return "stopped" as const;

  // The runtime record's timestamp is an upper bound on its owner's OS start time.
  const recordedAt = Date.parse(startedAt);
  if (!Number.isFinite(recordedAt)) return "unknown" as const;
  const result = yield* input.runner
    .run({
      ...legacyOwnerStartTimeCommand(pid, input.platform, input.env),
      timeout: Duration.seconds(2),
      maxOutputBytes: 16_384,
    })
    .pipe(Effect.option);
  if (!input.alive(pid)) return "stopped" as const;
  if (
    Option.isNone(result) ||
    result.value.code !== 0 ||
    result.value.timedOut ||
    result.value.stdoutTruncated ||
    result.value.stdoutInvalidUtf8
  ) {
    return "unknown" as const;
  }

  const stdout = result.value.stdout.trim();
  const observedAt = Date.parse(input.platform === "win32" ? stdout : `${stdout} UTC`);
  if (!Number.isFinite(observedAt)) return "unknown" as const;

  // Legacy ISO records can omit milliseconds, and Unix ps floors to whole seconds.
  // A floor can hide a later time within its own bucket, never in the next one.
  const fractionDigits = /T\d{2}:\d{2}:\d{2}\.(\d+)/u.exec(startedAt)?.[1]?.length ?? 0;
  const recordPrecision = 10 ** Math.max(0, 3 - fractionDigits);
  const processPrecision = input.platform === "win32" ? 1 : 1_000;
  if (observedAt >= recordedAt + recordPrecision) return "stopped" as const;
  if (observedAt + processPrecision - 1 <= recordedAt) return "live" as const;
  return "unknown" as const;
});
