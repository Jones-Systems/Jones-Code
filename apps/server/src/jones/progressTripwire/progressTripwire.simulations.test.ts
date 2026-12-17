import { describe, expect, it } from "@effect/vitest";

import { PLANTED_FAULTS, SIMULATIONS, realSystem } from "./progressTripwire.testkit.ts";

type SimulationId = keyof typeof SIMULATIONS;
const SIMULATION_IDS = Object.keys(SIMULATIONS) as Array<SimulationId>;

describe("W25 progress tripwire simulations", () => {
  it.each(SIMULATION_IDS.map((id) => ({ id })))("$id holds", ({ id }) => {
    expect(SIMULATIONS[id](realSystem)).toEqual([]);
  });
});

// Each simulation must fail against at least one plausible regression it exists to catch.
const CAUGHT_BY: ReadonlyArray<{
  readonly id: SimulationId;
  readonly fault: keyof typeof PLANTED_FAULTS;
}> = [
  { id: "SIM-14", fault: "greenDoesNotClear" },
  { id: "SIM-14", fault: "framesEveryOpenTick" },
  { id: "SIM-14", fault: "framesOnAdvised" },
  { id: "SIM-15", fault: "overrideIgnored" },
  { id: "SIM-15", fault: "refusalIgnoresMode" },
  { id: "SIM-15", fault: "refusesWhenAdvised" },
  { id: "SIM-15", fault: "refusesOtherEffects" },
  { id: "SIM-15", fault: "rerunsNotCounted" },
  { id: "SIM-16", fault: "calmWaitsRunTheClock" },
  { id: "SIM-17", fault: "advancesIgnoredByCycles" },
  { id: "SIM-17", fault: "awaitedSendsCounted" },
  { id: "SIM-17", fault: "framesOnAdvised" },
  { id: "SIM-18", fault: "pausesRunTheClock" },
  { id: "SIM-18", fault: "calmWaitsRunTheClock" },
];

describe("W25 progress tripwire simulations catch planted faults", () => {
  it.each(CAUGHT_BY)("$id catches $fault", ({ id, fault }) => {
    expect(SIMULATIONS[id](PLANTED_FAULTS[fault](realSystem))).not.toEqual([]);
  });

  it("covers every simulation", () => {
    expect(new Set(CAUGHT_BY.map(({ id }) => id))).toEqual(new Set(SIMULATION_IDS));
  });
});
