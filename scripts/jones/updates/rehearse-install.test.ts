import { describe, expect, it } from "vite-plus/test";
import {
  compareTraces,
  defaultMode,
  formatTrace,
  type InstallRehearsalTrace,
  layerForScenario,
  layersFor,
  main,
  tail,
  UI_JOURNEYS,
} from "./rehearse-install.ts";

const trace = (
  layers: InstallRehearsalTrace["layers"],
  mode: InstallRehearsalTrace["mode"] = "all",
): InstallRehearsalTrace => ({
  schema: "jones.install-rehearsal/v1",
  ok: layers.every((layer) => layer.status !== "fail"),
  mode,
  host: { platform: "darwin", arch: "arm64", freeGiB: 100 },
  startedAt: "2026-12-05T00:00:00.000Z",
  elapsedMs: 1000,
  layers,
});

const fleet = (status: "pass" | "fail", elapsedMs = 10) =>
  ({
    layer: "L1",
    name: "Headless fleet",
    status,
    elapsedMs,
    scenarios: [
      {
        id: "held-vps-does-not-block-laptop",
        issue: "#1353",
        status,
        elapsedMs,
        ...(status === "fail"
          ? { firstFailure: { phase: "laptop-download", detail: "blocked by VPS" } }
          : {}),
      },
    ],
  }) as const;

describe("install rehearsal command", () => {
  it("selects layers by mode and defaults to the fast ladder off a roomy Apple Silicon Mac", () => {
    expect(layersFor("fast")).toEqual(["L0", "L1"]);
    expect(layersFor("mac")).toEqual(["L0", "L1", "L2"]);
    expect(layersFor("ui")).toEqual(["L0", "L1", "L3"]);
    expect(layersFor("all")).toEqual(["L0", "L1", "L2", "L3"]);
    expect(defaultMode({ macHost: true, freeGiB: 100 }).mode).toBe("all");
    expect(defaultMode({ macHost: true, freeGiB: 12 })).toEqual({
      mode: "fast",
      reason: "12 GiB free, under 40 GiB",
    });
    expect(defaultMode({ macHost: false, freeGiB: 500 }).mode).toBe("fast");
  });

  it("routes a scenario to the layer that owns it", () => {
    for (const journey of UI_JOURNEYS) expect(layerForScenario(journey.id)).toBe("L3");
    expect(layerForScenario("jones-boundary-strict")).toBe("L0");
    expect(layerForScenario("held-vps-does-not-block-laptop")).toBe("L1");
    const lab = 'export const SCENARIOS = ["manual-happy-end-to-end"] as const;';
    expect(layerForScenario("manual-happy-end-to-end", lab)).toBe("L2");
    expect(layerForScenario("manual-happy-end-to-end")).toBe("L1");
    expect(new Set(UI_JOURNEYS.map((journey) => journey.id)).size).toBe(UI_JOURNEYS.length);
  });

  it("compares behavior, not timing, and ignores layers either run did not execute", () => {
    expect(compareTraces(trace([fleet("pass", 10)]), trace([fleet("pass", 9000)]))).toEqual([]);
    expect(compareTraces(trace([fleet("pass")]), trace([fleet("fail")]))).toEqual([
      { key: "L1", baseline: "pass", current: "fail" },
      {
        key: "L1/held-vps-does-not-block-laptop",
        baseline: "pass",
        current: "fail@laptop-download",
      },
    ]);
    const unavailable = {
      layer: "L2",
      name: "macOS lab",
      status: "unavailable",
      elapsedMs: 0,
      reason: "not in this checkout",
      scenarios: [],
    } as const;
    const lab = {
      ...unavailable,
      status: "pass",
      scenarios: [{ id: "manual-happy-end-to-end", status: "pass", elapsedMs: 1 }],
    } as const;
    expect(compareTraces(trace([fleet("pass"), lab]), trace([fleet("pass"), unavailable]))).toEqual(
      [],
    );
  });

  it("compares only the scenarios a selected run executed", () => {
    const full = trace([fleet("pass")]);
    const selected = { ...trace([{ ...fleet("fail"), scenarios: [] }]), scenario: "other" };
    expect(compareTraces(full, selected)).toEqual([]);
    expect(compareTraces(full, { ...trace([fleet("fail")]), scenario: "x" })).toEqual([
      {
        key: "L1/held-vps-does-not-block-laptop",
        baseline: "pass",
        current: "fail@laptop-download",
      },
    ]);
  });

  it("summarizes sticking points and known gaps in plain text", () => {
    const text = formatTrace(
      trace([
        fleet("fail"),
        {
          layer: "L3",
          name: "Install status UI",
          status: "pass",
          elapsedMs: 5,
          scenarios: [
            {
              id: "ui-ahead-follower-in-plan",
              status: "pass",
              elapsedMs: 5,
              knownGap: "reads as a failed download",
            },
          ],
        },
      ]),
      [{ key: "L1", baseline: "pass", current: "fail" }],
    );
    expect(text).toContain("FAIL");
    expect(text).toContain("L1 held-vps-does-not-block-laptop at laptop-download: blocked by VPS");
    expect(text).toContain("L3 ui-ahead-follower-in-plan (known gap): reads as a failed download");
    expect(text).toContain("1 behavioral difference(s) from the baseline:");
  });

  it("reports the failing lines of a child's output", () => {
    expect(
      tail(
        [
          "Classified 3 changed paths; 1 violations",
          "accepted-unsupported: a.ts: fixed URL",
          "unclassified-path: b.ts: Changed path has no explicit classification",
          "done",
        ].join("\n"),
      ),
    ).toBe(
      "Classified 3 changed paths; 1 violations | unclassified-path: b.ts: Changed path has no explicit classification",
    );
    expect(tail("one\ntwo\nthree\nfour")).toBe("two | three | four");
  });

  it("refuses more than one mode and a scenario its mode does not run", async () => {
    expect(await main(["--fast", "--all"])).toBe(2);
    expect(await main(["--fast", "--scenario", "ui-held-vps-skipped"])).toBe(2);
  });
});
