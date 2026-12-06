import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  legacyOwnerStartedBeforeRecord,
  legacyOwnerStartTimeCommand,
} from "../../legacyServerOwner.ts";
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

  // The legacy ownership check deliberately folds unparseable output into "live".
  // Host status distinguishes missing identity evidence from a matching process.
  const stdout = result.value.stdout.trim();
  const observedAt = Date.parse(input.platform === "win32" ? stdout : `${stdout} UTC`);
  if (!Number.isFinite(observedAt)) return "unknown" as const;
  return legacyOwnerStartedBeforeRecord(stdout, recordedAt, input.platform)
    ? ("live" as const)
    : ("stopped" as const);
});
