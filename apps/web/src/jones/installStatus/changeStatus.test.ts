import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";
import { changeRows, parseChange, type Machine } from "./changeStatus";

const fix = "a".repeat(40);
const newer = "b".repeat(40);
const older = "c".repeat(40);
const comparisons = [
  { base: newer, head: fix, relation: "behind" },
  { base: older, head: fix, relation: "ahead" },
] as const;
const machine = (sha: string | null, installed: string | null = null): Machine => ({
  label: "Mini",
  checkedAt: 123,
  offline: false,
  builds: {
    environmentId: EnvironmentId.make("mini"),
    server: { version: "2", sha },
    desktop: null,
    installed,
  },
});

describe("Install change check", () => {
  it("accepts only Jones Code links, numbers and commit IDs", () => {
    expect(parseChange(" 234 ")).toBe("pr-234");
    expect(parseChange("#234")).toBe("pr-234");
    expect(parseChange("https://github.com/Jones-Systems/Jones-Code/pull/234#discussion")).toBe(
      "pr-234",
    );
    expect(parseChange("https://github.com/Jones-Systems/Jones-Code/commit/ABCDEF0")).toBe(
      "abcdef0",
    );
    expect(parseChange(fix)).toBe(fix);
    for (const invalid of [
      "main",
      "#0",
      "abc",
      "-1",
      "https://github.com/other/repo/pull/2",
      "https://github.com/Jones-Systems/Jones-Code/pull/abcdeff",
    ])
      expect(parseChange(invalid)).toBeNull();
  });

  it("distinguishes running, missing, installed and inconclusive evidence", () => {
    const rows = changeRows(
      [
        machine(fix),
        machine(newer),
        machine(older),
        machine(older, newer),
        machine(null, newer),
        { ...machine(fix), offline: true },
        machine("d".repeat(40)),
        machine(older, "d".repeat(40)),
      ],
      fix,
      comparisons,
    );
    expect(rows.map((row) => row.status)).toEqual([
      "running",
      "running",
      "missing",
      "restart",
      "unknown",
      "unknown",
      "unknown",
      "unknown",
    ]);
    expect(
      changeRows([machine(newer)], fix, [{ base: newer, head: fix, relation: "diverged" }])[0]
        ?.status,
    ).toBe("missing");
    expect(
      changeRows([machine(newer)], fix, [{ base: newer, head: older, relation: "behind" }])[0]
        ?.status,
    ).toBe("unknown");
  });

  it("keeps different desktop and server builds visible even on the same machine", () => {
    const host = machine(older, newer);
    const desktop = { version: "3", sha: newer };
    expect(
      changeRows([{ ...host, builds: { ...host.builds!, desktop } }], fix, comparisons),
    ).toMatchObject([
      { part: "server", status: "restart", checkedAt: 123 },
      { part: "desktop", status: "running" },
    ]);
    expect(
      changeRows(
        [{ ...host, builds: { ...host.builds!, desktop: host.builds!.server } }],
        fix,
        comparisons,
      ),
    ).toHaveLength(1);
  });
});
