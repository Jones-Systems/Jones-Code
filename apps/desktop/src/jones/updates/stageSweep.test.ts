// oxlint-disable effecttsgo/node-builtin-import -- Synthetic staging trees in a temporary directory.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { startPlan } from "@t3tools/client-runtime/jones/install-plan/model";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { hasJonesPartialDownloadSweepCandidate, listJonesStageSweepHandles } from "./stageSweep.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => NodeFSP.rm(root, { recursive: true, force: true })),
  );
});

async function runtime() {
  const root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-stage-sweep-")),
  );
  roots.push(root);
  const updates = NodePath.join(root, "jones-updates");
  await NodeFSP.mkdir(updates);
  return { root, updates };
}

const h = (digit: string) => digit.repeat(64);

describe("listJonesStageSweepHandles", () => {
  it("lists indexed, attempt and legacy stages and leaves out any plan-journal handle", async () => {
    const { root, updates } = await runtime();
    await NodeFSP.mkdir(NodePath.join(updates, "artifacts", "completed"), { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(updates, "artifacts", "completed", `${h("1")}.json`),
      "{}",
    );
    await NodeFSP.writeFile(
      NodePath.join(updates, "artifacts", "completed", `${h("4")}.json`),
      "{}",
    );
    await NodeFSP.writeFile(NodePath.join(updates, "artifacts", "completed", "notes.json"), "{}");
    await NodeFSP.mkdir(NodePath.join(updates, "apps", "attempts", "stage-abc", h("2")), {
      recursive: true,
    });
    await NodeFSP.mkdir(NodePath.join(updates, "artifacts", h("3")));
    const journal = NodePath.join(root, "jones-install-plan", "archived-1");
    await NodeFSP.mkdir(journal, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(journal, "plan.json"),
      JSON.stringify({ candidate: { stagedHandle: h("4") } }),
    );

    expect(await listJonesStageSweepHandles(updates)).toEqual([h("1"), h("2"), h("3")]);
  });

  it("rediscovers a cleanup marker after both indexes and attempts are gone", async () => {
    const { updates } = await runtime();
    const cleanup = NodePath.join(updates, "stage-cleanup");
    await NodeFSP.mkdir(cleanup);
    await NodeFSP.writeFile(NodePath.join(cleanup, `apps-${h("1")}.json`), "{}");
    expect(await listJonesStageSweepHandles(updates)).toEqual([h("1")]);
  });

  it.each(["current", "archived", "held"])(
    "checks the Laptop gate and recovery duty in a %s plan",
    async (state) => {
      const { root, updates } = await runtime();
      const journal = NodePath.join(root, "jones-install-plan", "profile");
      await NodeFSP.mkdir(journal, { recursive: true });
      await NodeFSP.mkdir(NodePath.join(updates, "apps", h("1")), { recursive: true });
      const now = "2026-10-27T05:00:00Z";
      const planId = "11111111-1111-4111-8111-111111111111";
      const base = startPlan({
        planId,
        now,
        origin: "update-button",
        laptopEnvironmentId: EnvironmentId.make("laptop"),
        select: [],
        from: { version: "old" },
        target: {
          repository: "Jones-Systems/Jones-Code",
          sourceSha: "a".repeat(40),
          sourceTree: "b".repeat(40),
          version: "new",
        },
      });
      const plan = {
        ...base,
        laptop: {
          ...base.laptop,
          operations: [
            {
              operationId: planId,
              step: "download",
              requestedAt: now,
              createdStagedHandle: h("1"),
              result: { status: state === "held" ? "held" : "completed", at: now },
            },
          ],
          gate: {
            openedAt: now,
            transactionId: h("2"),
            activeGeneration: h("2"),
            basis: "plan-install",
            activeSource: base.target.sourceSha,
            activeTree: base.target.sourceTree,
          },
        },
      };
      await NodeFSP.writeFile(
        NodePath.join(journal, "plan.json"),
        JSON.stringify({
          schema: 1,
          current: state === "current" ? plan : null,
          last: state === "current" ? null : plan,
        }),
      );
      expect(await listJonesStageSweepHandles(updates)).toEqual(
        state === "archived" ? [h("1")] : [],
      );
    },
  );

  it("offers nothing when the stores are absent or empty", async () => {
    const { updates } = await runtime();
    expect(await listJonesStageSweepHandles(updates)).toEqual([]);
  });

  it("offers nothing when a staging directory is not an owned real directory", async () => {
    const { root, updates } = await runtime();
    await NodeFSP.mkdir(NodePath.join(updates, "artifacts", "completed"), { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(updates, "artifacts", "completed", `${h("1")}.json`),
      "{}",
    );
    const elsewhere = NodePath.join(root, "elsewhere");
    await NodeFSP.mkdir(elsewhere);
    await NodeFSP.symlink(elsewhere, NodePath.join(updates, "apps"));
    expect(await listJonesStageSweepHandles(updates)).toEqual([]);
  });

  it("offers nothing when a plan journal record cannot be read as a bounded file", async () => {
    const { root, updates } = await runtime();
    await NodeFSP.mkdir(NodePath.join(updates, "artifacts", "completed"), { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(updates, "artifacts", "completed", `${h("1")}.json`),
      "{}",
    );
    const journal = NodePath.join(root, "jones-install-plan", "current");
    await NodeFSP.mkdir(NodePath.join(journal, "plan.json"), { recursive: true });
    expect(await listJonesStageSweepHandles(updates)).toEqual([]);
  });
});

it("dispatches partial cleanup only when an incomplete download has a worker record", async () => {
  const { updates } = await runtime();
  const attempt = NodePath.join(updates, "artifacts", "attempts", "stage-One234");
  expect(await hasJonesPartialDownloadSweepCandidate(updates)).toBe(false);
  await NodeFSP.mkdir(attempt, { recursive: true });
  expect(await hasJonesPartialDownloadSweepCandidate(updates)).toBe(false);
  await NodeFSP.writeFile(NodePath.join(attempt, "download-worker.json"), "{}");
  expect(await hasJonesPartialDownloadSweepCandidate(updates)).toBe(true);
  await NodeFSP.writeFile(NodePath.join(attempt, "completion.json"), "{}");
  expect(await hasJonesPartialDownloadSweepCandidate(updates)).toBe(false);
});
