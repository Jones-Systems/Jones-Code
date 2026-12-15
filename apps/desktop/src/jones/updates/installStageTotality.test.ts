import {
  INSTALL_DOCTOR_HOLD_HINTS,
  MANUAL_INSTALL_FAILURE_PHASE,
  MANUAL_INSTALL_STAGES,
  WARM_ACTIVATION_STAGES,
  WARM_HELD_CLEANUP_STAGES,
} from "@t3tools/shared/jones/installDoctorStages";
import { describe, expect, it } from "vite-plus/test";

import { jonesNativeHelperSource } from "./jonesNativeHelperSource.ts";

// The recovery classifier lives in the Python helper. These checks read its source so a stage
// added to the install or activation path cannot reach `unknown-phase` or an unexplained hold.

function pythonFunction(name: string): string {
  const start = jonesNativeHelperSource.indexOf(`\ndef ${name}(`);
  expect(start, `helper function ${name}`).toBeGreaterThan(0);
  const end = jonesNativeHelperSource.indexOf("\ndef ", start + 1);
  return jonesNativeHelperSource.slice(start, end < 0 ? undefined : end);
}

function pythonTuple(name: string): ReadonlyArray<string> {
  const match = new RegExp(`^${name} = \\(([^)]*)\\)$`, "m").exec(jonesNativeHelperSource);
  expect(match, `helper tuple ${name}`).not.toBeNull();
  return [...match![1]!.matchAll(/'([^']+)'/g)].map((value) => value[1]!);
}

const recordedPhases = (body: string) =>
  new Set([...body.matchAll(/\brecord\('([^']+)'/g)].map((match) => match[1]!));

/** Every quoted reason a classifier returns with class `hold`, ignoring membership tuples. */
function holdReasons(body: string): ReadonlyArray<string> {
  const reasons: string[] = [];
  for (const line of body.split("\n")) {
    if (!line.includes("'class': 'hold'")) continue;
    const expression = line.slice(line.indexOf("'reason':") + "'reason':".length);
    for (const match of expression.replace(/\([^()]*\)/g, "").matchAll(/'([^']+)'/g))
      reasons.push(match[1]!);
  }
  return reasons;
}

const sorted = (values: Iterable<string>) => [...values].toSorted();
const stagesOf = (table: Record<string, { readonly class: string }>, kind: string) =>
  sorted(
    Object.entries(table)
      .filter(([, stage]) => stage.class === kind)
      .map(([name]) => name),
  );

describe("manual install stage totality", () => {
  const recorded = recordedPhases(pythonFunction("manual_install"));

  it("classifies every stage a manual install records", () => {
    expect(recorded.has(MANUAL_INSTALL_FAILURE_PHASE)).toBe(true);
    recorded.delete(MANUAL_INSTALL_FAILURE_PHASE);
    expect(sorted(recorded)).toEqual(sorted(Object.keys(MANUAL_INSTALL_STAGES)));
  });

  it("matches the helper's pre-swap, admitted and mid-swap stage sets", () => {
    expect(sorted(pythonTuple("MANUAL_PRE_SWAP"))).toEqual(
      stagesOf(MANUAL_INSTALL_STAGES, "abort-clean"),
    );
    expect(sorted(pythonTuple("MANUAL_ADMITTED"))).toEqual(
      stagesOf(MANUAL_INSTALL_STAGES, "roll-forward"),
    );
    const classify = pythonFunction("manual_classify");
    const midSwap = /'mid-swap' if stopped in \(([^)]*)\)/.exec(classify);
    expect(midSwap, "manual_classify names its mid-swap stages").not.toBeNull();
    expect(sorted([...midSwap![1]!.matchAll(/'([^']+)'/g)].map((value) => value[1]!))).toEqual(
      stagesOf(MANUAL_INSTALL_STAGES, "hold"),
    );
    // A launched receipt with settled cleanup is the only clean manual stage.
    expect(classify).toContain(
      "if phase == 'launched' and receipt.get('recoveryReserveCleanup') != 'held':",
    );
    expect(stagesOf(MANUAL_INSTALL_STAGES, "terminal")).toEqual(["launched"]);
  });
});

describe("warm activation stage totality", () => {
  const activation = pythonFunction("activate");

  it("classifies every phase an activation journal records", () => {
    const recorded = recordedPhases(activation);
    // Startup reconciliation writes terminal phases directly into the journal.
    for (const match of jonesNativeHelperSource.matchAll(
      /dict\(journal\b[^\n]*?\bphase='([^']+)'|journal\.update\([^\n]*?\bphase='([^']+)'/g,
    ))
      recorded.add((match[1] ?? match[2])!);
    expect(sorted(recorded)).toEqual(sorted(Object.keys(WARM_ACTIVATION_STAGES)));
    expect(activation).toContain("journal = {'intent': intent, 'phase': 'intent'}");
  });

  it("matches the helper's terminal phases and activation hold reasons", () => {
    const classify = pythonFunction("warm_classify");
    expect(classify).toContain(
      "if phase in ('resumed', 'rolled-back') and journal.get('recoveryReserveCleanup') != 'held':",
    );
    expect(classify).toContain("if phase == 'resumed':");
    expect(classify).toContain("'reason': 'activation-' + str(phase)");
    expect(stagesOf(WARM_ACTIVATION_STAGES, "terminal")).toEqual(
      sorted(["resumed", "rolled-back"]),
    );
    expect(sorted(Object.keys(WARM_HELD_CLEANUP_STAGES))).toEqual(
      stagesOf(WARM_ACTIVATION_STAGES, "terminal"),
    );
    for (const [phase, stage] of Object.entries(WARM_ACTIVATION_STAGES))
      if (stage.class === "hold") expect(stage.reason).toBe(`activation-${phase}`);
    expect(WARM_HELD_CLEANUP_STAGES["rolled-back"]).toEqual({
      class: "hold",
      reason: "activation-rolled-back",
    });
  });
});

describe("install doctor hold guidance", () => {
  it("documents every hold reason a classifier names", () => {
    const named = [
      ...holdReasons(pythonFunction("manual_classify")),
      ...holdReasons(pythonFunction("warm_classify")),
      ...holdReasons(pythonFunction("install_doctor")),
    ].filter((reason) => !reason.endsWith("-"));
    expect(named).toEqual(
      expect.arrayContaining(["mid-swap", "unknown-phase", "maintenance-pending"]),
    );
    const stageHolds = [
      ...Object.values(MANUAL_INSTALL_STAGES),
      ...Object.values(WARM_ACTIVATION_STAGES),
      ...Object.values(WARM_HELD_CLEANUP_STAGES),
    ].flatMap((stage) => (stage.class === "hold" ? [stage.reason] : []));
    for (const reason of new Set([...named, ...stageHolds]))
      expect(INSTALL_DOCTOR_HOLD_HINTS[reason]?.trim(), `hint for ${reason}`).toBeTruthy();
  });
});
