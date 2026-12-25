import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { MainStatusReport, ScheduledTaskMainStatus } from "./mainStatus.ts";

const decodeReport = Schema.decodeUnknownOption(MainStatusReport);
const decodeStatus = Schema.decodeUnknownSync(ScheduledTaskMainStatus);
const report = {
  schema: "jones.main-status/v1",
  repository: "acme/atlas",
  branch: "main",
  state: "red",
  finishedAt: "2026-12-24T10:00:00Z",
  redSince: "2026-12-24T09:00:00+01:00",
  failure: "Server tests",
  runUrl: "https://github.com/acme/atlas/actions/runs/42",
};
const accepts = (fields: Record<string, unknown>) =>
  Option.isSome(decodeReport({ ...report, ...fields }));

describe("main status report", () => {
  it("accepts every documented state, with unknown values as null", () => {
    expect(accepts({})).toBe(true);
    expect(accepts({ runUrl: "https://github.com/acme/atlas/actions/runs/42/job/7" })).toBe(true);
    expect(
      accepts({ state: "unknown", finishedAt: null, redSince: null, failure: null, runUrl: null }),
    ).toBe(true);
  });

  it.each([
    { schema: "jones.main-status/v2" },
    { repository: "atlas" },
    { repository: "acme/atlas/extra" },
    { branch: "" },
    { branch: "main\nignored" },
    { state: "yellow" },
    { finishedAt: "yesterday" },
    { finishedAt: "2026-12-24T10:00:00" },
    { redSince: undefined },
    { runUrl: "http://github.com/acme/atlas/actions/runs/42" },
    { runUrl: "https://github.com.example.com/acme/atlas/actions/runs/42" },
    { runUrl: "https://user@github.com/acme/atlas/actions/runs/42" },
    { runUrl: "https://github.com/acme/atlas/pull/42" },
    { runUrl: "javascript:alert(1)" },
    { runUrl: `https://github.com/acme/atlas/actions/runs/${"4".repeat(500)}` },
  ])("rejects %j", (fields) => {
    expect(accepts(fields)).toBe(false);
  });
});

it("reads a state added by a newer server as unknown instead of dropping the task", () => {
  const { schema: _, ...status } = report;
  expect(
    decodeStatus({ ...status, state: "paused", checkedAt: "2026-12-24T10:05:00Z" }).state,
  ).toBe("unknown");
});
