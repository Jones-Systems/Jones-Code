import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";
import { changeRows, changeSummary, parseChange, type Machine } from "./changeStatus";
import {
  buildCurrency,
  canceledPlanSummary,
  deviceStatusSummary,
  laptopStatusSummary,
  planStatus,
  withoutStatusCode,
} from "./statusSummary";

const a = "a".repeat(40);
const b = "b".repeat(40);

describe("device status summary", () => {
  it.each([
    ["no_device_status", "Checking status", "neutral"],
    ["status_loading", "Checking status", "neutral"],
    ["enrollment_pending", "Checking status", "neutral"],
    ["following_enrollment_pending", "Checking status", "neutral"],
    ["session_checking", "Checking access", "neutral"],
    ["status_stale", "Status stale", "warning"],
    ["enrollment_read_failed", "Can't verify", "warning"],
    ["session_check_failed", "Can't verify", "warning"],
    ["permission_denied", "Can't join", "neutral"],
    ["missing_operations_capability", "Can't join", "neutral"],
    [undefined, "Can't join", "neutral"],
  ] as const)("shows the correct headline and tone for %s", (joinCode, headline, tone) => {
    const joinReason = "Join explanation.";
    expect(deviceStatusSummary({ joinReason, ...(joinCode ? { joinCode } : {}) })).toEqual({
      headline,
      tone,
      detail: joinReason,
    });
  });

  it("reports a removed device already on the target as up to date, with no second status", () => {
    expect(
      deviceStatusSummary({
        phase: "removed",
        text: "Removed · never started",
        membership: "removed",
        operationCount: 0,
        runningTarget: true,
      }),
    ).toEqual({
      tone: "success",
      headline: "Up to date",
      detail: "Skipped in this plan · already on this build",
    });
    expect(
      deviceStatusSummary({ phase: "removed", membership: "removed", operationCount: 0 }),
    ).toEqual({
      tone: "neutral",
      kind: "skipped",
      headline: "Not in plan",
      detail: "Removed before it started",
    });
  });

  it("asks for review when an older plan still holds the device, without truncating the reason", () => {
    expect(deviceStatusSummary({ recoveryHeld: true, joinReason: "ignored" })).toEqual({
      tone: "warning",
      kind: "review",
      headline: "Needs review",
      detail: "Review an older update in Recovery history before joining",
    });
  });

  it("states build currency for devices outside the plan", () => {
    expect(deviceStatusSummary({ currency: "current" }).headline).toBe("Up to date");
    expect(deviceStatusSummary({ currency: "behind" })).toMatchObject({
      tone: "warning",
      headline: "Lagging behind",
    });
    expect(deviceStatusSummary({ currency: "unknown" }).headline).toBe("Not in plan");
  });

  it("colors outcomes: verified green, waiting amber, failures and silence red", () => {
    expect(deviceStatusSummary({ phase: "done", text: "Updated · verified" })).toEqual({
      tone: "success",
      headline: "Updated",
      detail: "Verified on this build",
    });
    expect(deviceStatusSummary({ phase: "queued", text: "Waits for Laptop" })).toMatchObject({
      tone: "warning",
      headline: "Waiting on Laptop",
    });
    expect(
      deviceStatusSummary({
        phase: "installing",
        text: "Install failed at step 3 of 7",
        progress: { active: false, kind: "install", phase: "failed" },
      }),
    ).toEqual({
      tone: "destructive",
      headline: "Install failed",
      detail: "Install failed at step 3 of 7",
    });
    expect(
      deviceStatusSummary({
        phase: "downloading",
        text: "Can't reach · last heard 18m ago",
        attention: { kind: "unreachable", text: "Can't reach · last heard 18m ago" },
      }),
    ).toEqual({ tone: "destructive", headline: "Can't reach", detail: "Last heard 18m ago" });
    expect(
      deviceStatusSummary({
        phase: "installing",
        text: "Restarting",
        progress: { active: true, kind: "install", phase: "running", restarting: true },
      }).headline,
    ).toBe("Restarting");
  });

  it("keeps raw receipt codes out of the status line", () => {
    expect(
      deviceStatusSummary({
        phase: "not-updated",
        text: "Not updated · cleanup-recovered",
        code: "cleanup-recovered",
      }),
    ).toEqual({ tone: "destructive", headline: "Didn't update", detail: "Not updated" });
    expect(withoutStatusCode("This plan's attempt: Held · busy", "busy")).toBe(
      "This plan's attempt: Held",
    );
  });

  it("marks recovery in a closed plan for review and never reports unrun devices as failures", () => {
    expect(
      deviceStatusSummary({ phase: "held", text: "Cleanup unconfirmed", recoveryPending: true }),
    ).toEqual({
      tone: "warning",
      kind: "review",
      headline: "Needs review",
      detail: "Cleanup unconfirmed · Recovery pending",
    });
    expect(
      deviceStatusSummary({
        phase: "queued",
        text: "Not started · scheduling closed",
        closed: true,
      }),
    ).toMatchObject({ tone: "warning", kind: "skipped", headline: "Didn't run" });
  });

  it("says a host on a newer build waits, and still reports a real download failure", () => {
    const failed = {
      phase: "not-updated",
      text: "Download request did not start",
      progress: { active: false, kind: "download", phase: "failed" },
    } as const;
    expect(deviceStatusSummary({ ...failed, runsNewerBuild: true })).toEqual({
      tone: "neutral",
      headline: "Waiting",
      detail: "Already on a newer build than this plan",
    });
    expect(deviceStatusSummary(failed)).toMatchObject({
      tone: "destructive",
      headline: "Didn't update",
      detail: "Download request did not start",
    });
  });
});

describe("Laptop status summary", () => {
  const base = {
    archived: false,
    recoveryPending: false,
    reopenToCheckInstall: false,
    earlierAttemptFailed: false,
  };

  it("says Updated for a verified Laptop and mentions a superseded failed attempt plainly", () => {
    expect(
      laptopStatusSummary({
        ...base,
        phase: "verified",
        text: "Updated · verified",
        earlierAttemptFailed: true,
        code: "install-failed",
      }),
    ).toEqual({
      tone: "success",
      headline: "Updated",
      detail: "Verified on this build (earlier attempt failed)",
    });
  });

  it("reports an available update as lagging behind and a failed install as red", () => {
    expect(laptopStatusSummary({ ...base, phase: "preview" })).toMatchObject({
      tone: "warning",
      headline: "Lagging behind",
    });
    expect(
      laptopStatusSummary({
        ...base,
        phase: "failed",
        lastStep: "install",
        text: "Install didn't finish",
      }),
    ).toMatchObject({ tone: "destructive", headline: "Install failed" });
  });
});

describe("plan status", () => {
  const plan = {
    preview: false,
    archived: false,
    cancelled: false,
    complete: false,
    recoveryNeeded: false,
  };
  it("distinguishes active, canceled, recovery and finished plans", () => {
    expect(planStatus(plan).label).toBe("Active");
    expect(planStatus({ ...plan, archived: true, cancelled: true })).toMatchObject({
      label: "Canceled",
      tone: "warning",
    });
    expect(planStatus({ ...plan, archived: true, recoveryNeeded: true }).label).toBe(
      "Recovery needed",
    );
    expect(planStatus({ ...plan, archived: true }).label).toBe("Finished");
    expect(planStatus({ ...plan, preview: true }).label).toBe("Available");
  });

  it("summarizes a canceled plan by what updated, what never ran and what needs review", () => {
    expect(
      canceledPlanSummary([
        { tone: "success", headline: "Updated" },
        { tone: "warning", kind: "skipped", headline: "Didn't run" },
        { tone: "warning", kind: "skipped", headline: "Didn't run" },
        { tone: "warning", kind: "review", headline: "Needs review" },
      ]),
    ).toBe("Stopped early · 1 updated · 2 didn't run · 1 needs review");
    expect(
      canceledPlanSummary([
        { tone: "warning", kind: "review", headline: "Needs review" },
        { tone: "warning", kind: "review", headline: "Status unknown" },
      ]),
    ).toBe("Stopped early · 2 need review");
  });
});

describe("build currency", () => {
  it("compares exact sources only", () => {
    expect(buildCurrency(a, a)).toBe("current");
    expect(buildCurrency(b, a)).toBe("behind");
    expect(buildCurrency(undefined, a)).toBe("unknown");
    expect(buildCurrency("0.1.0", a)).toBe("unknown");
  });
});

describe("Install change check", () => {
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

  it("summarizes only exceptions and requires positive evidence for every machine", () => {
    const summarize = (hosts: Machine[]) =>
      changeSummary(
        changeRows(hosts, fix, comparisons).map((row) => ({
          ...row,
          name: row.part ? row.label + " " + row.part : row.label,
        })),
      );
    expect(summarize([]).allRunning).toBe(false);
    expect(summarize([machine(fix), machine(newer)]).allRunning).toBe(true);
    expect(summarize([machine(fix), machine(null)]).allRunning).toBe(false);
    const mini = machine(older, fix);
    expect(
      summarize([
        { ...machine(fix), label: "VPS" },
        { ...machine(null), label: "Laptop" },
        { ...machine(older), label: "Test Server" },
        { ...mini, builds: { ...mini.builds!, desktop: { version: "3", sha: fix } } },
      ]),
    ).toEqual({
      allRunning: false,
      missing: ["Test Server"],
      restart: ["Mini server"],
      unknown: ["Laptop"],
    });
    expect(
      summarize([{ ...mini, builds: { ...mini.builds!, desktop: { version: "1", sha: older } } }])
        .restart,
    ).toEqual(["Mini"]);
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
