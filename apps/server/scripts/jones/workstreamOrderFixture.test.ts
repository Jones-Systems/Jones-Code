// oxlint-disable effecttsgo/node-builtin-import -- These CLI tests create and remove their own fixture-path scratch.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import { describe, expect, it } from "vite-plus/test";
import {
  resolveWorkstreamFixtureHome,
  verifyWorkstreamOrder,
  workstreamFixtureOrigin,
} from "./workstreamOrderFixture.ts";

const alpha = "workstream-order-alpha";
const baseline = [
  { id: "workstream-order-a1", title: "A1", orderKey: "m", workstreamId: alpha },
  { id: "workstream-order-a2", title: "A2", orderKey: "m", workstreamId: alpha },
  { id: "workstream-order-a3", title: "A3", orderKey: "n", workstreamId: alpha },
  { id: "workstream-order-u1", title: "U1", orderKey: "t", workstreamId: null },
];

describe("workstream order fixture", () => {
  it("checks every baseline key and membership for a refused drop", () => {
    expect(() => verifyWorkstreamOrder(baseline, "refused")).not.toThrow();
    expect(() => verifyWorkstreamOrder(baseline.slice(0, 3), "refused")).toThrow("U1");
    for (const [index, row] of baseline.entries()) {
      const changed = [...baseline];
      changed[index] = { ...row, orderKey: "c" };
      expect(() => verifyWorkstreamOrder(changed, "refused")).toThrow(row.title);
      changed[index] = { ...row, workstreamId: "wrong" };
      expect(() => verifyWorkstreamOrder(changed, "refused")).toThrow(row.title);
    }
  });

  it("requires the placed Alpha membership, key g, and intact sibling order", () => {
    const placed = baseline.map((row) =>
      row.title === "U1" ? { ...row, workstreamId: alpha, orderKey: "g" } : row,
    );
    expect(() => verifyWorkstreamOrder(placed.toReversed(), "placed")).not.toThrow();
    expect(() => verifyWorkstreamOrder(baseline, "placed")).toThrow("U1");
    expect(() =>
      verifyWorkstreamOrder(
        [
          ...placed,
          {
            id: "unexpected",
            title: "Extra",
            orderKey: "h",
            workstreamId: alpha,
          },
        ],
        "placed",
      ),
    ).toThrow("Unexpected saved Alpha order");
  });

  it("validates the loopback origin against the selected runtime descriptor", () => {
    const runtime = {
      version: 1 as const,
      pid: 123,
      port: 3773,
      host: "127.0.0.1",
      origin: "http://127.0.0.1:3773",
      startedAt: "2026-12-01T00:00:00.000Z",
    };
    expect(workstreamFixtureOrigin(runtime)).toBe(runtime.origin);
    for (const changed of [
      { origin: "http://example.com:3773" },
      { origin: "http://127.0.0.1:3999" },
      { host: "0.0.0.0" },
      { serviceManaged: true },
    ]) {
      expect(() => workstreamFixtureOrigin({ ...runtime, ...changed })).toThrow("loopback");
    }
  });

  it("checks that the fixture home and its resolved parent stay within the worktree", async () => {
    const parent = NodePath.resolve(import.meta.dirname, "../../../../.t3");
    await NodeFSP.mkdir(parent, { recursive: true });
    const root = await NodeFSP.mkdtemp(NodePath.join(parent, "workstream-order-test-"));
    try {
      await NodeFSP.mkdir(NodePath.join(root, "actual"));
      await NodeFSP.symlink(NodePath.join(root, "actual"), NodePath.join(root, "link"), "dir");
      await expect(resolveWorkstreamFixtureHome(root, "actual/fixture")).resolves.toBe(
        NodePath.join(root, "actual", "fixture"),
      );
      await expect(resolveWorkstreamFixtureHome(root, "../elsewhere")).rejects.toThrow("inside");
      await expect(resolveWorkstreamFixtureHome(root, "link/fixture")).rejects.toThrow("symlinked");
    } finally {
      await NodeFSP.rm(root, { recursive: true });
    }
  });

  it("exits promptly and removes the fixture home when the dev runner cannot spawn", async () => {
    const parent = NodePath.resolve(import.meta.dirname, "../../../../.t3");
    await NodeFSP.mkdir(parent, { recursive: true });
    const scratch = await NodeFSP.mkdtemp(NodePath.join(parent, "workstream-order-test-"));
    const home = NodePath.join(scratch, "fixture");
    try {
      await expect(
        NodeUtil.promisify(NodeChildProcess.execFile)(
          process.execPath,
          [
            NodePath.join(import.meta.dirname, "workstreamOrderFixture.ts"),
            "serve",
            "--home-dir",
            home,
          ],
          { env: { PATH: scratch }, timeout: 4_000 },
        ),
      ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("spawn vp ENOENT") });
      await expect(NodeFSP.stat(home)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await NodeFSP.rm(scratch, { recursive: true });
    }
  });
});
