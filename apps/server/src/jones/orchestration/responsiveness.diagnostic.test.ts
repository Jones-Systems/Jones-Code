import { it } from "@effect/vitest";
import {
  responsivenessBrowserLauncher,
  responsivenessScenario,
} from "./responsiveness.diagnosticFixtures.ts";

// No allocation, worker, subprocess, socket or loop sampler in normal discovery.
for (const { mode, workModeEnabled } of [
  { mode: "idle" as const, workModeEnabled: false },
  { mode: "idle" as const, workModeEnabled: true },
  { mode: "reader-demand" as const, workModeEnabled: false },
  { mode: "reader-demand" as const, workModeEnabled: true },
  { mode: "composed" as const, workModeEnabled: false },
  { mode: "composed" as const, workModeEnabled: true },
] as const) {
  it.live.skipIf(
    process.env.JONES_RESPONSIVENESS_V1 !== "1" || process.env.JONES_RESPONSIVENESS_LAUNCH === "1",
  )(`V1 file-backed socket/read qualification: ${mode}, Work Mode ${workModeEnabled}`, () =>
    responsivenessScenario(mode, workModeEnabled),
  );
}

// Root owns one admitted launcher process; finish POST or the explicit lifetime
// closes its complete scope before deleting only the fixture's exact directory.
// oxlint-disable-next-line t3code/no-test-timeout-or-unreasoned-skip -- Interactive opt-in launcher waits for the browser finish event; its explicit lifetime bounds resource ownership rather than allowing a slow test retry.
it.live.skipIf(
  process.env.JONES_RESPONSIVENESS_V1 !== "1" || process.env.JONES_RESPONSIVENESS_LAUNCH !== "1",
)("V1 synthetic browser fixture launcher", () => responsivenessBrowserLauncher(), 1_860_000);
