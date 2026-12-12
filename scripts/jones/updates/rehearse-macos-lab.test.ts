// oxlint-disable effecttsgo/node-builtin-import -- Pure scope-guard checks over private temporary paths; the live lab is opt-in.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  LAB_HOST_SUPPORTED,
  LabFailure,
  SCENARIOS,
  assertConfined,
  buildAsar,
  compareReports,
  diffTripwire,
  labRunRoot,
  type LabReport,
  type TripwireSnapshot,
} from "./rehearse-macos-lab.ts";

const temporary: string[] = [];
afterEach(async () => {
  for (const path of temporary.splice(0)) await NodeFSP.rm(path, { recursive: true, force: true });
});

async function scratch(): Promise<string> {
  const path = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "lab-guard-")),
  );
  temporary.push(path);
  return path;
}

describe("rehearsal lab scope guards", () => {
  it("accepts only an owned run directory without helper-refused segments", () => {
    const base = "/Users/someone/Library/Caches/jones-install-rehearsal";
    expect(labRunRoot(base, "lab-20261205-abc123")).toBe(`${base}/lab-20261205-abc123`);
    expect(() => labRunRoot("/Users/someone/Library/Caches/other", "lab-20261205-abc123")).toThrow(
      LabFailure,
    );
    expect(() => labRunRoot(base, "../escape")).toThrow(LabFailure);
    expect(() =>
      labRunRoot("/private/tmp/x/jones-install-rehearsal", "lab-20261205-abc123"),
    ).toThrow(/tmp/);
    expect(() => labRunRoot("/Volumes/x/jones-install-rehearsal", "lab-20261205-abc123")).toThrow(
      /Volumes/,
    );
  });

  it("confines paths to the root and refuses symbolic-link escapes", async () => {
    const root = await scratch();
    const outside = await scratch();
    await NodeFSP.mkdir(NodePath.join(root, "inside"));
    await NodeFSP.symlink(outside, NodePath.join(root, "link"));
    expect(assertConfined(root, NodePath.join(root, "inside", "new-file"))).toBe(
      NodePath.join(root, "inside", "new-file"),
    );
    expect(() => assertConfined(root, NodePath.join(root, "..", "sibling"))).toThrow(
      /outside the lab root/,
    );
    expect(() => assertConfined(root, "/Applications/Jones Code.app")).toThrow(
      /outside the lab root/,
    );
    expect(() => assertConfined(root, NodePath.join(root, "link", "file"))).toThrow(
      /symbolic link/,
    );
  });
});

describe("rehearsal lab tripwire", () => {
  const snapshot: TripwireSnapshot = {
    liveApp: { sha256: "a".repeat(64), size: 10, mtimeMs: 1, ino: 2 },
    t3: { mtimeMs: 3, entries: ["d userdata", "f keybindings.json"] },
    images: [
      { path: "/Users/someone/Downloads/other.dmg", devices: ["/dev/disk4", "/dev/disk4s1"] },
    ],
  };

  it("reports nothing for an unchanged host", () => {
    expect(diffTripwire(snapshot, structuredClone(snapshot))).toEqual([]);
  });

  it("reports live app, ~/.t3 and attachment changes", () => {
    const changed: TripwireSnapshot = {
      liveApp: { ...snapshot.liveApp!, sha256: "b".repeat(64) },
      t3: { mtimeMs: 4, entries: snapshot.t3!.entries },
      images: [
        ...snapshot.images,
        {
          path: "/Users/someone/Library/Caches/jones-install-rehearsal/run/x.dmg",
          devices: ["/dev/disk9"],
        },
      ],
    };
    expect(diffTripwire(snapshot, changed)).toEqual([
      "/Applications/Jones Code.app/Contents/Info.plist changed",
      "~/.t3 mtime changed",
      "DMG attached: /Users/someone/Library/Caches/jones-install-rehearsal/run/x.dmg /dev/disk9",
    ]);
    expect(
      diffTripwire(snapshot, { ...snapshot, t3: { mtimeMs: 3, entries: ["d userdata"] } }),
    ).toEqual(["~/.t3 top-level entries changed"]);
  });
});

describe("rehearsal lab fixtures and reports", () => {
  it("builds an ASAR whose header indexes packed files", () => {
    const asar = buildAsar({
      "package.json": Buffer.from("{}"),
      "apps/server/dist/bin.mjs": Buffer.from("x"),
    });
    const headerLength = asar.readUInt32LE(12);
    const header = JSON.parse(asar.subarray(16, 16 + headerLength).toString()) as {
      files: {
        "package.json": { offset: string; size: number };
        apps: { files: { server: unknown } };
      };
    };
    expect(asar.readUInt32LE(4)).toBe(headerLength + 8);
    expect(header.files["package.json"]).toEqual({ offset: "0", size: 2 });
    expect(asar.subarray(16 + headerLength, 18 + headerLength).toString()).toBe("{}");
    expect(header.files.apps.files.server).toBeDefined();
  });

  it("flags newly failing scenarios, failed budgets and host changes as regressions", () => {
    const report = (ok: boolean, changes: string[] = []) =>
      ({
        elapsedMs: 1,
        metrics: { peakRssBytes: 1, peakScratchBytes: 1, dmgBytes: 1 },
        budgets: [
          { id: "peak-rss-bytes", limit: 1, observed: ok ? 1 : 2, status: ok ? "pass" : "fail" },
        ],
        tripwire: { changes },
        scenarios: [{ id: SCENARIOS[0], ok, elapsedMs: 1, evidence: {} }],
      }) as unknown as LabReport;
    expect(compareReports(report(true), report(true)).regressions).toEqual([]);
    expect(
      compareReports(report(true), report(false, ["~/.t3 mtime changed"])).regressions,
    ).toEqual([`${SCENARIOS[0]} regressed`, "peak-rss-bytes over budget", "live host changed"]);
  });
});

// The live lab compiles, signs, attaches DMGs and runs processes under ~/Library/Caches, so it
// runs only on request on Apple Silicon macOS: JONES_MACOS_LAB=1. It runs the CLI so the memory
// budget measures the lab, not this test worker.
const live = LAB_HOST_SUPPORTED && process.env.JONES_MACOS_LAB === "1";
describe.runIf(live)("macOS rehearsal lab (live)", () => {
  it("passes every scenario within budget without touching the live host", async () => {
    const result = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
      NodeChildProcess.execFile(
        process.execPath,
        [NodePath.join(import.meta.dirname, "rehearse-macos-lab.ts"), "--json"],
        { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
        (error, stdout) => resolve({ code: error === null ? 0 : (error.code as number), stdout }),
      );
    });
    const report = JSON.parse(result.stdout) as LabReport;
    expect(report.scenarios.filter((scenario) => !scenario.ok)).toEqual([]);
    expect(report.tripwire.changes).toEqual([]);
    expect(report.leaks).toEqual({ processes: [], images: [] });
    expect(report.budgets.filter((budget) => budget.status === "fail")).toEqual([]);
    expect(report.ok).toBe(true);
    expect(result.code).toBe(0);
  });
});
