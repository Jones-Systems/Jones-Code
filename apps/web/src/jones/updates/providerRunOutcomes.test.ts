import { EnvironmentId, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import type { ProviderUpdateRun } from "~/components/ProviderUpdateLaunchNotification.logic";
import { jonesMachineProviderFailure, jonesProviderRunOutcomes } from "./providerRunOutcomes";

function run(
  instanceId: string,
  result: ProviderUpdateRun["result"],
  driver = "codex",
): ProviderUpdateRun {
  return {
    environmentId: EnvironmentId.make("mini"),
    machineLabel: "Mini",
    driver: ProviderDriverKind.make(driver),
    instanceId: ProviderInstanceId.make(instanceId),
    result,
  };
}

function finished(instanceId: string, status: "succeeded" | "unchanged", driver = "codex") {
  return run(
    instanceId,
    AsyncResult.success({
      providers: [
        {
          instanceId: ProviderInstanceId.make(instanceId),
          driver: ProviderDriverKind.make(driver),
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-12-18T00:00:00.000Z",
          models: [],
          skills: [],
          slashCommands: [],
          updateState: {
            status,
            startedAt: "2026-12-18T00:00:00.000Z",
            finishedAt: "2026-12-18T00:01:00.000Z",
            message: status === "unchanged" ? "Version did not change." : null,
            output: null,
          },
        },
      ],
    }),
    driver,
  );
}

describe("Jones Update everything provider outcomes", () => {
  it("reports unverified and interrupted installs as failures with every line", () => {
    const outcomes = jonesProviderRunOutcomes([
      finished("personal", "succeeded"),
      finished("work", "unchanged", "claudeAgent"),
      run("team", AsyncResult.failure(Cause.interrupt())),
    ]);
    expect(outcomes.map((outcome) => outcome.status)).toEqual(["updated", "failed", "failed"]);
    const failure = jonesMachineProviderFailure(outcomes)?.split("\n");
    expect(failure).toHaveLength(2);
    expect(failure?.[0]).toContain("Version did not change.");
    expect(failure?.[1]).toBe("Mini · team: Provider update interrupted");
  });

  it("has no failure when every provider updated", () => {
    expect(
      jonesMachineProviderFailure(jonesProviderRunOutcomes([finished("a", "succeeded")])),
    ).toBe(null);
  });
});
