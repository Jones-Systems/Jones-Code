import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { legacyOwnerStartTimeCommand } from "../../legacyServerOwner.ts";
import * as ProcessRunner from "../../processRunner.ts";
import type { PersistedServerRuntimeState } from "../../serverRuntimeState.ts";

type Runner = ProcessRunner.ProcessRunner["Service"];
type Identity = "live" | "stopped" | "unknown";

const probe = (
  runner: Runner,
  command: Pick<ProcessRunner.ProcessRunInput, "command" | "args" | "env">,
) =>
  runner.run({ ...command, timeout: Duration.seconds(2), maxOutputBytes: 16_384 }).pipe(
    Effect.option,
    Effect.map((result) =>
      Option.isSome(result) &&
      result.value.code === 0 &&
      !result.value.timedOut &&
      !result.value.stdoutTruncated &&
      !result.value.stdoutInvalidUtf8
        ? Option.some(result.value.stdout)
        : Option.none<string>(),
    ),
  );

const BOOT_ID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/u;

/**
 * Exact OS start identities, compared verbatim. Linux pairs the boot ID with the start tick from
 * `/proc/<pid>/stat`, which clock changes never move. macOS `ps` prints the start time the kernel
 * stored at fork, to the second; the PID can only recur after its owner exits and the PID space
 * wraps. Windows has no probe here, since PowerShell would slow every server start.
 */
const startTokenProbe = (pid: number, platform: NodeJS.Platform) => {
  if (platform === "linux") {
    return {
      scheme: "linux-proc",
      command: "cat",
      args: ["/proc/sys/kernel/random/boot_id", `/proc/${pid}/stat`],
      parse: (stdout: string) => {
        const lineEnd = stdout.indexOf("\n");
        const bootId = stdout.slice(0, lineEnd).trim();
        const stat = stdout.slice(lineEnd + 1);
        const nameEnd = stat.lastIndexOf(")");
        // Fields after the parenthesized name start at field 3; field 22 is the start tick.
        const startTick = stat
          .slice(nameEnd + 1)
          .trim()
          .split(/\s+/u)[19];
        return lineEnd > 0 && nameEnd > 0 && BOOT_ID.test(bootId) && /^\d+$/u.test(startTick ?? "")
          ? `${bootId}:${startTick}`
          : undefined;
      },
    } as const;
  }
  if (platform === "darwin") {
    return {
      scheme: "darwin-ps",
      command: "ps",
      args: ["-p", String(pid), "-o", "lstart="],
      env: { LC_ALL: "C", TZ: "UTC" },
      parse: (stdout: string) => stdout.trim() || undefined,
    } as const;
  }
  return undefined;
};

const readStartToken = Effect.fnUntraced(function* (input: {
  readonly pid: number;
  readonly platform: NodeJS.Platform;
  readonly runner: Runner;
}) {
  const tokenProbe = startTokenProbe(input.pid, input.platform);
  if (tokenProbe === undefined) return Option.none<string>();
  const stdout = yield* probe(input.runner, tokenProbe);
  return Option.flatMap(stdout, (value) => {
    const token = tokenProbe.parse(value);
    return token === undefined
      ? Option.none<string>()
      : Option.some(`${tokenProbe.scheme}:${token}`);
  });
});

/**
 * Adds this server's exact OS start identity to its runtime record where the platform has one.
 * Without it, the record stays publishable and readers fall back to the legacy comparison.
 */
export const withRuntimeProcessStartTime = Effect.fn("runtimeProcessIdentity.withStartTime")(
  function* (state: PersistedServerRuntimeState) {
    const token = yield* readStartToken({
      pid: state.pid,
      platform: yield* HostProcess.Platform,
      runner: yield* ProcessRunner.ProcessRunner,
    }).pipe(Effect.catchCause(() => Effect.succeed(Option.none<string>())));
    return Option.isSome(token) ? { ...state, processStartTime: token.value } : state;
  },
);

/**
 * The most a reported start can trail the true one; reports only truncate. Linux procps floors
 * boot time and start uptime separately, macOS `ps` floors once, and Windows keeps whole
 * milliseconds of a creation time that may trail by one coarse clock tick (at most 15.625 ms).
 */
const reportLagMs = (platform: NodeJS.Platform) =>
  platform === "linux" ? 2_000 : platform === "win32" ? 20 : 1_000;
// An owner writes its record while starting, so a start far older than the record is a misread.
const MAX_START_BEFORE_RECORD_MS = 24 * 60 * 60 * 1_000;

/**
 * Classifies a legacy record that has only `startedAt`, which its owner wrote after starting. A
 * process that started after the record reused the PID. `live` needs the latest possible true
 * start to precede the earliest instant the record can mean; anything in between is unknown.
 */
export const classifyLegacyStart = (input: {
  readonly observedAt: number;
  readonly startedAt: string;
  readonly platform: NodeJS.Platform;
}): Identity => {
  const recordedAt = Date.parse(input.startedAt);
  if (!Number.isFinite(recordedAt) || !Number.isFinite(input.observedAt)) return "unknown";
  // Legacy ISO records can omit milliseconds; the true record time lies within that precision.
  const fractionDigits = /T\d{2}:\d{2}:\d{2}\.(\d+)/u.exec(input.startedAt)?.[1]?.length ?? 0;
  const recordPrecision = 10 ** Math.max(0, 3 - fractionDigits);
  if (input.observedAt >= recordedAt + recordPrecision) return "stopped";
  if (
    input.observedAt + reportLagMs(input.platform) <= recordedAt &&
    input.observedAt >= recordedAt - MAX_START_BEFORE_RECORD_MS
  ) {
    return "live";
  }
  return "unknown";
};

export const readRuntimeProcessIdentity = Effect.fnUntraced(function* (input: {
  readonly state: PersistedServerRuntimeState;
  readonly alive: (pid: number) => boolean;
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly runner: Runner;
}) {
  const { pid, startedAt, processStartTime } = input.state;
  if (!input.alive(pid)) return "stopped" as const;

  // A token from another probe scheme cannot be compared, so the record is treated as legacy.
  const scheme = startTokenProbe(pid, input.platform)?.scheme;
  if (scheme !== undefined && processStartTime?.startsWith(`${scheme}:`) === true) {
    const observed = yield* readStartToken({ pid, platform: input.platform, runner: input.runner });
    if (!input.alive(pid)) return "stopped" as const;
    if (Option.isNone(observed)) return "unknown" as const;
    return observed.value === processStartTime ? ("live" as const) : ("stopped" as const);
  }

  if (!Number.isFinite(Date.parse(startedAt))) return "unknown" as const;
  const stdout = yield* probe(
    input.runner,
    legacyOwnerStartTimeCommand(pid, input.platform, input.env),
  );
  if (!input.alive(pid)) return "stopped" as const;
  if (Option.isNone(stdout)) return "unknown" as const;
  const reported = stdout.value.trim();
  return classifyLegacyStart({
    observedAt: Date.parse(input.platform === "win32" ? reported : `${reported} UTC`),
    startedAt,
    platform: input.platform,
  });
});
