import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { ChildProcessSpawner } from "effect/process";

import { readRuntimeProcessIdentity } from "./runtimeProcessIdentity.ts";

it.effect.each([
  ["linux", "2026-10-07T00:00:00.100Z", "Wed Oct  7 00:00:01 2026", "stopped"],
  ["linux", "2026-10-07T00:00:00Z", "Wed Oct  7 00:00:00 2026", "unknown"],
  ["linux", "2026-10-07T00:00:00.899Z", "Wed Oct  7 00:00:00 2026", "unknown"],
  ["linux", "2026-10-07T00:00:00.999Z", "Wed Oct  7 00:00:00 2026", "live"],
  ["win32", "2026-10-07T00:00:00.000Z", "2026-10-07T00:00:00.9000000Z", "stopped"],
  ["win32", "2026-10-07T00:00:00.900Z", "2026-10-07T00:00:00.9000000Z", "live"],
] as const)(
  "compares %s record %s with process start %s",
  ([platform, startedAt, stdout, expected]) =>
    Effect.gen(function* () {
      const outcome = yield* readRuntimeProcessIdentity({
        state: { version: 1, pid: 123, port: 4321, origin: "http://127.0.0.1:4321", startedAt },
        alive: () => true,
        platform,
        env: {},
        runner: {
          run: () =>
            Effect.succeed({
              stdout,
              stderr: "",
              code: ChildProcessSpawner.ExitCode(0),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            }),
        },
      });
      expect(outcome).toBe(expected);
    }),
);
