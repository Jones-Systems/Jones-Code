// oxlint-disable effecttsgo/node-builtin-import -- Private report fixtures need exact owner-only modes.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { readInstallCopies } from "./installCopies.ts";

const read = Effect.fn(function* (report: unknown, mode = 0o600) {
  const home = yield* Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "install-copies-"))),
    (directory) => Effect.promise(() => NodeFSP.rm(directory, { recursive: true })),
  );
  if (report !== undefined)
    yield* Effect.promise(async () => {
      await NodeFSP.mkdir(NodePath.join(home, "runtime"));
      await NodeFSP.writeFile(
        NodePath.join(home, "runtime", "jones-install-retention-status.json"),
        typeof report === "string" ? report : JSON.stringify(report),
        { mode },
      );
    });
  return yield* readInstallCopies(home);
});

const report = {
  protocol: 1,
  operation: "install-retention-gc",
  status: "retired",
  mode: "retire",
  passes: 2,
  retiredBundles: [],
  retiredReceipts: [],
  retiredDatabaseSnapshots: ["manual:a", "warm:b"],
  reclaimedBundleBytes: 0,
  reclaimedDatabaseBytes: 9_000,
  pending: { receipts: 0, bundles: 0, databaseSnapshots: 1 },
  copies: { offered: 1, offeredBytes: 4_000, keptBytes: 5_000, uncovered: 2, uncoveredBytes: 700 },
  checkedAt: "2026-12-01T00:00:00.000Z",
};

describe("readInstallCopies", () => {
  it.effect("reports counts and sizes without the transaction ids", () =>
    Effect.gen(function* () {
      expect(yield* read(report)).toEqual({
        status: "retired",
        checkedAt: report.checkedAt,
        copies: report.copies,
        removed: 2,
        removedBytes: 9_000,
      });
    }),
  );

  it.effect("still explains a hold recorded by a build that did not count copies", () =>
    Effect.gen(function* () {
      const { copies: _, ...older } = report;
      expect(
        yield* read({
          ...older,
          status: "held",
          reason: "Unsettled database retirement; retention held.",
          retiredDatabaseSnapshots: [],
          reclaimedDatabaseBytes: 0,
          heldSince: "2026-11-30T00:00:00.000Z",
        }),
      ).toEqual({
        status: "held",
        checkedAt: report.checkedAt,
        reason: "Unsettled database retirement; retention held.",
        heldSince: "2026-11-30T00:00:00.000Z",
        removed: 0,
        removedBytes: 0,
      });
    }),
  );

  it.effect("has nothing to say without a report it can trust", () =>
    Effect.gen(function* () {
      expect(yield* read(undefined)).toBeNull();
      expect(yield* read("{")).toBeNull();
      expect(yield* read({ ...report, operation: "other" })).toBeNull();
      expect(yield* read(report, 0o644)).toBeNull();
    }),
  );
});
