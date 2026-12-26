import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../../processRunner.ts";
import type { PersistedServerRuntimeState } from "../../serverRuntimeState.ts";
import {
  readRuntimeProcessIdentity,
  withRuntimeProcessStartTime,
} from "./runtimeProcessIdentity.ts";

const bootId = "0f9d3c1e-6a52-4f0b-9c3e-2d7b8a1e4c55";
// Field 22 (start tick) follows a process name holding spaces and parentheses.
const procStat = (startTick: number) =>
  `123 (t3 (server) x) S 1 123 123 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 11 0 ${startTick} 0 0\n`;

const output = (stdout: string, code = 0) => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const state = (startedAt: string, processStartTime?: string): PersistedServerRuntimeState => ({
  version: 1,
  pid: 123,
  port: 4321,
  origin: "http://127.0.0.1:4321",
  startedAt,
  ...(processStartTime === undefined ? {} : { processStartTime }),
});

const identify = (input: {
  readonly platform: NodeJS.Platform;
  readonly state: PersistedServerRuntimeState;
  readonly stdout: Partial<Record<string, string>>;
}) => {
  const commands: string[] = [];
  return readRuntimeProcessIdentity({
    state: input.state,
    alive: () => true,
    platform: input.platform,
    env: {},
    runner: {
      run: (command) => {
        commands.push(command.command);
        // Windows resolves PowerShell from the host environment; any other command answers there.
        const stdout = input.stdout[command.command] ?? input.stdout["*"];
        return Effect.succeed(stdout === undefined ? output("", 1) : output(stdout));
      },
    },
  }).pipe(Effect.map((identity) => ({ identity, commands })));
};

it.effect.each([
  // A later process can report the record's second, or the second before it on Linux.
  ["linux", "2026-10-07T00:00:00.100Z", "Wed Oct  7 00:00:01 2026", "stopped"],
  ["linux", "2026-10-07T00:00:01.050Z", "Wed Oct  7 00:00:00 2026", "unknown"],
  ["linux", "2026-10-07T00:00:00Z", "Wed Oct  7 00:00:00 2026", "unknown"],
  ["linux", "2026-10-07T00:00:01.999Z", "Wed Oct  7 00:00:00 2026", "unknown"],
  ["linux", "2026-10-07T00:00:02.000Z", "Wed Oct  7 00:00:00 2026", "live"],
  ["linux", "2026-10-07T00:00:02Z", "Tue Oct  6 23:59:59 2026", "live"],
  ["linux", "2026-10-07T00:00:02.000Z", "Sun Oct  4 00:00:00 2026", "unknown"],
  ["darwin", "2026-10-07T00:00:00.999Z", "Wed Oct  7 00:00:00 2026", "unknown"],
  ["darwin", "2026-10-07T00:00:01.000Z", "Wed Oct  7 00:00:00 2026", "live"],
  // A start in the record's millisecond, or on its clock tick, can still follow the record.
  ["win32", "2026-10-07T00:00:00.000Z", "2026-10-07T00:00:00.9000000Z", "stopped"],
  ["win32", "2026-10-07T00:00:00.900Z", "2026-10-07T00:00:00.9004000Z", "unknown"],
  ["win32", "2026-10-07T00:00:00.915Z", "2026-10-07T00:00:00.9000000Z", "unknown"],
  ["win32", "2026-10-07T00:00:00.920Z", "2026-10-07T00:00:00.9000000Z", "live"],
] as const)(
  "classifies a legacy %s record %s with process start %s",
  ([platform, startedAt, reported, expected]) =>
    Effect.gen(function* () {
      const { identity } = yield* identify({
        platform,
        state: state(startedAt),
        stdout: { [platform === "win32" ? "*" : "ps"]: reported },
      });
      expect(identity).toBe(expected);
    }),
);

it.effect("never trusts a Linux PID reused within the procps truncation window", () =>
  Effect.gen(function* () {
    // The record is written at 01.050; a replacement starts 900 ms later, at 01.950. procps
    // floors boot time and uptime separately, so it can report 00:00:00 for that start.
    const { identity } = yield* identify({
      platform: "linux",
      state: state("2026-10-07T00:00:01.050Z"),
      stdout: { ps: "Wed Oct  7 00:00:00 2026" },
    });
    expect(identity).not.toBe("live");
  }),
);

it.effect.each([
  ["linux", `linux-proc:${bootId}:4242`, { cat: `${bootId}\n${procStat(4242)}` }, "live"],
  ["linux", `linux-proc:${bootId}:4242`, { cat: `${bootId}\n${procStat(4243)}` }, "stopped"],
  [
    "linux",
    `linux-proc:${bootId}:4242`,
    { cat: `${bootId.replace("0f", "1f")}\n${procStat(4242)}` },
    "stopped",
  ],
  ["linux", `linux-proc:${bootId}:4242`, {}, "unknown"],
  ["darwin", "darwin-ps:Wed Oct  7 00:00:00 2026", { ps: "Wed Oct  7 00:00:00 2026\n" }, "live"],
  ["darwin", "darwin-ps:Wed Oct  7 00:00:00 2026", { ps: "Wed Oct  7 00:00:01 2026\n" }, "stopped"],
] as const)(
  "compares the exact %s start token %s verbatim",
  ([platform, token, stdout, expected]) =>
    Effect.gen(function* () {
      // The record time alone would be ambiguous, so the exact token decides.
      const { identity, commands } = yield* identify({
        platform,
        state: state("2026-10-07T00:00:00.000Z", token),
        stdout,
      });
      expect(identity).toBe(expected);
      expect(commands).toEqual([platform === "linux" ? "cat" : "ps"]);
    }),
);

it.effect("treats a token from another probe scheme as a legacy record", () =>
  Effect.gen(function* () {
    const { identity, commands } = yield* identify({
      platform: "darwin",
      state: state("2026-10-07T00:00:02.000Z", `linux-proc:${bootId}:4242`),
      stdout: { ps: "Wed Oct  7 00:00:00 2026" },
    });
    expect(identity).toBe("live");
    expect(commands).toEqual(["ps"]);
  }),
);

it.effect.each([
  ["linux", { cat: `${bootId}\n${procStat(4242)}` }, `linux-proc:${bootId}:4242`],
  ["darwin", { ps: "Wed Oct  7 00:00:00 2026\n" }, "darwin-ps:Wed Oct  7 00:00:00 2026"],
  ["linux", {}, undefined],
  ["win32", {}, undefined],
] as const)("records the exact %s start token when publishing", ([platform, stdout, expected]) =>
  Effect.gen(function* () {
    const published = yield* withRuntimeProcessStartTime(state("2026-10-07T00:00:00.000Z")).pipe(
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: (command) => {
          const value = (stdout as Partial<Record<string, string>>)[command.command];
          return value === undefined
            ? Effect.die("probe unavailable")
            : Effect.succeed(output(value));
        },
      }),
    );
    expect(published.processStartTime).toBe(expected);
    expect(published.startedAt).toBe("2026-10-07T00:00:00.000Z");
  }),
);
