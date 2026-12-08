// @effect-diagnostics globalDate:off - Fixed timestamps exercise lease expiry and step durations.
import { expect, it } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts";
import type {
  JonesInstallPlanDevice,
  JonesInstallPlanHostOperation,
} from "@t3tools/contracts/jones/installPlan";
import type { JonesOperationReceipt } from "@t3tools/contracts/jones/jonesOperations";
import type { JonesUpdateProgress, JonesUpdateState } from "@t3tools/contracts/jones/jonesUpdates";
import {
  deviceStageTimeline,
  STEP_DETAILS_NOT_RETAINED,
  STEP_TIMINGS_NOT_RECORDED,
} from "./stages.ts";

const host = EnvironmentId.make("mini");
const source = "a".repeat(40);
const planId = "11111111-1111-4111-8111-111111111111";
const setupId = "22222222-2222-4222-8222-222222222222";
const downloadId = "33333333-3333-4333-8333-333333333333";
const installId = "44444444-4444-4444-8444-444444444444";
const at = (clock: string) => `2026-10-27T05:${clock}Z`;
const ms = (clock: string) => Date.parse(at(clock));

function device(
  operations: readonly JonesInstallPlanHostOperation[],
  route: JonesInstallPlanDevice["route"] = "follower-operations",
): JonesInstallPlanDevice {
  return {
    environmentId: host,
    label: "Mini",
    route,
    membership: "selected",
    addedAt: at("00:00"),
    operations,
  };
}

function input(operationId: string, action: JonesOperationReceipt["action"]) {
  return {
    operationId,
    environmentId: host,
    expectedInstalledSource: "c".repeat(40),
    action,
    correlation: { planId, deviceKey: host },
  };
}

function hostOperation(
  step: "download" | "install",
  operationId: string,
  phase: JonesOperationReceipt["phase"] | undefined,
  times: { readonly accepted?: string; readonly updated?: string; readonly lease?: string } = {},
  extra: Partial<JonesOperationReceipt> = {},
): JonesInstallPlanHostOperation {
  const action: JonesOperationReceipt["action"] =
    step === "download"
      ? { kind: "download-exact", targetSource: source }
      : { kind: "install", stagedHandle: "stage", currentVersion: "old", targetSource: source };
  const base = input(operationId, action);
  return {
    step,
    operationId,
    lease: {
      claimant: "window:a",
      reservedAt: at("00:00"),
      leaseUntil: times.lease ?? at("09:00"),
    },
    request: { kind: "operation-start", input: base },
    ...(phase === undefined
      ? {}
      : {
          receipt: {
            ...base,
            protocol: 1,
            phase,
            ...(times.accepted === undefined ? {} : { acceptedAt: times.accepted }),
            updatedAt: times.updated ?? at("00:00"),
            ...extra,
          },
        }),
  };
}

function setupOperation(
  extra: Partial<JonesInstallPlanHostOperation> = {},
  lease = { reservedAt: at("00:00"), leaseUntil: at("09:00") },
): JonesInstallPlanHostOperation {
  return {
    step: "directive",
    operationId: setupId,
    lease: { claimant: "window:a", ...lease },
    request: {
      kind: "plan-directive",
      input: {
        environmentId: host,
        enrollmentId: "55555555-5555-4555-8555-555555555555",
        directiveId: setupId,
        expectedDirectiveId: null,
        repository: "Jones-Systems/Jones-Code",
        targetSource: source,
        targetTree: "b".repeat(40),
      },
    },
    ...extra,
  };
}

function record(
  kind: "download" | "install",
  operationId: string,
  options: {
    readonly phase: JonesUpdateProgress["phase"];
    readonly stepIndex: number;
    readonly steps: ReadonlyArray<readonly [key: string, label: string, from: string, to?: string]>;
    readonly updatedAt: string;
    readonly error?: JonesUpdateProgress["error"];
  },
): JonesUpdateProgress {
  const current = options.steps[options.stepIndex - 1]!;
  return {
    schema: 1,
    kind,
    operationId,
    phase: options.phase,
    stepIndex: options.stepIndex,
    stepCount: options.steps.length,
    stepKey: current[0],
    stepLabel: current[1],
    stepStartedAt: at(current[2]),
    startedAt: at(options.steps[0]![2]),
    updatedAt: at(options.updatedAt),
    reportedAt: at(options.updatedAt),
    steps: options.steps.map(([key, label, from, to]) => ({
      key,
      label,
      startedAt: at(from),
      ...(to === undefined ? {} : { endedAt: at(to) }),
    })),
    ...(options.error === undefined ? {} : { error: options.error }),
  };
}

const finishedDownload = (operationId = downloadId) =>
  record("download", operationId, {
    phase: "done",
    stepIndex: 2,
    updatedAt: "01:22",
    steps: [
      ["download", "Downloading the selected build", "00:10", "01:20"],
      ["verify-stage", "Verifying and staging the download", "01:20", "01:22"],
    ],
  });

const runningInstall = (operationId = installId) =>
  record("install", operationId, {
    phase: "prep",
    stepIndex: 2,
    updatedAt: "02:05",
    steps: [
      ["verify-runtime", "Verifying the selected runtime", "01:30", "02:00"],
      ["startup-readiness", "Checking startup readiness", "02:00"],
      ["restart", "Restarting into the new runtime", "02:30"],
    ],
  });

function hostState(patch: Partial<JonesUpdateState> = {}): JonesUpdateState {
  return {
    source: "jones-actions",
    channel: "jones-main",
    phase: "installing",
    environmentId: host,
    capability: { check: true, download: true, install: true, operations: 1, progressHistory: 1 },
    ...patch,
  };
}

const stage = (view: ReturnType<typeof deviceStageTimeline>, key: string) =>
  view.stages.find((item) => item.key === key)!;

it("shows setup as sent, waiting with last-heard and expiry, and not yet applied", () => {
  const view = deviceStageTimeline(device([setupOperation()]), hostState(), ms("00:20"), {
    now: ms("00:30"),
  });
  const setup = stage(view, "setup");
  expect(setup).toMatchObject({
    status: "active",
    operationId: setupId,
    stepsSource: "plan",
    startedAt: ms("00:00"),
    setupWait: { label: "Mini", expired: false, lastHeardAt: ms("00:20"), expiresAt: ms("09:00") },
  });
  expect(setup.steps.map(({ label, status }) => [label, status])).toEqual([
    ["Setup sent to Mini", "done"],
    ["Waiting for Mini to confirm", "current"],
    ["Host applies setup", "pending"],
  ]);
  expect(setup.view).toMatchObject({ active: true, stepStartedAt: ms("00:00"), stepIndex: 2 });
  expect(view.defaultStage).toBe("setup");
});

it("holds setup whose lease expired without a confirmation", () => {
  const view = deviceStageTimeline(device([setupOperation()]), hostState(), undefined, {
    now: ms("10:00"),
  });
  expect(stage(view, "setup")).toMatchObject({
    status: "held",
    error: { code: "setup-unconfirmed" },
    setupWait: { expired: true },
  });
  expect(stage(view, "setup").steps[1]?.status).toBe("unconfirmed");
  expect(stage(view, "setup").view?.active).toBe(false);
});

it("finishes setup when the host applied it, with the wait as its duration", () => {
  const applied = setupOperation({
    directive: { kind: "applied", observedAt: at("00:42"), directive: {} as never },
  });
  const setup = stage(deviceStageTimeline(device([applied]), null, undefined), "setup");
  expect(setup).toMatchObject({ status: "done", durationMs: 42_000 });
  expect(setup.setupWait).toBeUndefined();
  expect(setup.steps.map(({ status }) => status)).toEqual(["done", "done", "done"]);
  expect(setup.steps[1]?.durationMs).toBe(42_000);
  expect(setup.steps[2]?.label).toBe("Host applied setup");
});

it("fails setup with the host's refusal reason", () => {
  const refused = setupOperation({
    directive: {
      kind: "refused",
      observedAt: at("00:10"),
      reason: "not-enrolled",
      message: "No fleet enrollment on this host.",
    },
  });
  const setup = stage(deviceStageTimeline(device([refused]), null, undefined), "setup");
  expect(setup).toMatchObject({
    status: "failed",
    error: { code: "setup-not-enrolled", message: "No fleet enrollment on this host." },
  });
  expect(setup.steps[2]).toMatchObject({ label: "Host refused setup", status: "failed" });
  expect(setup.view?.error?.message).toBe("No fleet enrollment on this host.");
});

it("shows a fenced or superseded setup as ended at the fence time", () => {
  for (const outcome of ["fenced", "superseded"] as const) {
    const fenced = setupOperation({ directiveFence: { outcome, observedAt: at("01:00") } });
    const setup = stage(deviceStageTimeline(device([fenced]), null, undefined), "setup");
    expect(setup).toMatchObject({
      status: "failed",
      durationMs: 60_000,
      error: { code: `setup-${outcome}` },
    });
    expect(setup.steps[1]).toMatchObject({ status: "done", durationMs: 60_000 });
    expect(setup.steps[2]?.label).toBe(
      outcome === "fenced" ? "Old setup voided" : "A later setup replaced this one",
    );
  }
});

it("keeps the finished download's steps from host history while install runs", () => {
  const operations = [
    hostOperation("download", downloadId, "completed", {
      accepted: at("00:10"),
      updated: at("01:22"),
    }),
    hostOperation("install", installId, "running", { accepted: at("01:30"), updated: at("02:05") }),
  ];
  const state = hostState({
    progress: runningInstall(),
    progressHistory: [finishedDownload()],
  });
  const view = deviceStageTimeline(device(operations, "operations"), state, ms("02:06"), {
    now: ms("02:06"),
  });
  const download = stage(view, "download");
  expect(download).toMatchObject({
    status: "done",
    stepsSource: "history",
    operationId: downloadId,
    durationMs: 72_000,
  });
  expect(download.steps.map(({ key, status, durationMs }) => [key, status, durationMs])).toEqual([
    ["download", "done", 70_000],
    ["verify-stage", "done", 2_000],
  ]);
  expect(stage(view, "install")).toMatchObject({
    status: "active",
    stepsSource: "live",
    view: { active: true, stepKey: "startup-readiness" },
  });
  expect(stage(view, "setup")).toMatchObject({ status: "skipped", skipped: "not-needed" });
  expect(view.defaultStage).toBe("install");
});

it("falls back to plan receipts when the host keeps no step history", () => {
  const operations = [
    hostOperation("download", downloadId, "completed", {
      accepted: at("00:10"),
      updated: at("01:22"),
    }),
    hostOperation("install", installId, "running", { accepted: at("01:30"), updated: at("02:05") }),
  ];
  const older = hostState({
    capability: { check: true, download: true, install: true, operations: 1 },
    progress: runningInstall(),
  });
  const download = stage(
    deviceStageTimeline(device(operations, "operations"), older, undefined),
    "download",
  );
  expect(download).toMatchObject({
    status: "done",
    stepsSource: "unavailable",
    durationMs: 72_000,
    startedAt: ms("00:10"),
    note: STEP_TIMINGS_NOT_RECORDED,
    steps: [],
  });
  const retained = hostState({ progress: runningInstall(), progressHistory: [] });
  expect(
    stage(deviceStageTimeline(device(operations, "operations"), retained, undefined), "download")
      .note,
  ).toBe(STEP_DETAILS_NOT_RETAINED);
});

it("skips download that was never needed and install that has not started", () => {
  const stagedOnly = [
    hostOperation("install", installId, "completed", {
      accepted: at("01:30"),
      updated: at("03:00"),
    }),
  ];
  const view = deviceStageTimeline(device(stagedOnly), hostState(), undefined);
  expect(stage(view, "download")).toMatchObject({ status: "skipped", skipped: "already-staged" });
  expect(stage(view, "setup")).toMatchObject({ status: "skipped", skipped: "not-needed" });
  const queued = deviceStageTimeline(device([], "operations"), null, undefined);
  expect(queued.stages.map(({ key, status }) => [key, status])).toEqual([
    ["setup", "skipped"],
    ["download", "pending"],
    ["install", "pending"],
  ]);
  expect(deviceStageTimeline(device([]), null, undefined).stages[0]?.status).toBe("pending");
  const alreadyStaged = hostState({
    phase: "staged",
    stagedHandle: "stage",
    provenance: {
      repository: "Jones-Systems/Jones-Code",
      sourceSha: source,
      sourceTree: "b".repeat(40),
      workflow: "w",
      runId: 1,
      runAttempt: 1,
      artifactId: 1,
      artifactDigest: "sha256:x",
      platform: "linux",
      architecture: "x64",
    },
  });
  expect(
    stage(
      deviceStageTimeline(device([], "operations"), alreadyStaged, undefined, {
        targetSource: source,
      }),
      "download",
    ).skipped,
  ).toBe("already-staged");
  expect(
    stage(
      deviceStageTimeline(device([], "operations"), alreadyStaged, undefined, {
        targetSource: "d".repeat(40),
      }),
      "download",
    ).status,
  ).toBe("pending");
});

it("ignores host records for operations the plan does not contain", () => {
  const operations = [
    hostOperation("download", downloadId, "completed", {
      accepted: at("00:10"),
      updated: at("01:22"),
    }),
  ];
  const other = "99999999-9999-4999-8999-999999999999";
  const state = hostState({
    phase: "staged",
    progress: finishedDownload(other),
    progressHistory: [finishedDownload("88888888-8888-4888-8888-888888888888")],
  });
  const download = stage(
    deviceStageTimeline(device(operations, "operations"), state, undefined),
    "download",
  );
  expect(download).toMatchObject({ status: "done", stepsSource: "unavailable", steps: [] });
  expect(download.note).toBe(STEP_DETAILS_NOT_RETAINED);
});

it("does not let a running host record stand for a stage the ledger finished or failed", () => {
  const operations = [
    hostOperation("download", downloadId, "completed", {
      accepted: at("00:10"),
      updated: at("01:22"),
    }),
  ];
  const stale = record("download", downloadId, {
    phase: "download",
    stepIndex: 1,
    updatedAt: "00:30",
    steps: [["download", "Downloading the selected build", "00:10"]],
  });
  const done = stage(
    deviceStageTimeline(
      device(operations, "operations"),
      hostState({ progress: stale }),
      undefined,
    ),
    "download",
  );
  expect(done).toMatchObject({ status: "done", stepsSource: "unavailable", steps: [] });
  const failed = [
    hostOperation(
      "download",
      downloadId,
      "failed",
      { accepted: at("00:10"), updated: at("00:40") },
      { code: "download-failed", message: "The artifact could not be fetched." },
    ),
  ];
  expect(
    stage(deviceStageTimeline(device(failed, "operations"), null, undefined), "download"),
  ).toMatchObject({
    status: "failed",
    durationMs: 30_000,
    error: { code: "download-failed", message: "The artifact could not be fetched." },
  });
});

it("reads an install whose launcher outcome is unconfirmed as held, and a rollback as failed", () => {
  const unconfirmed = hostOperation(
    "install",
    installId,
    "running",
    { accepted: at("01:30"), updated: at("02:05") },
    { code: "launcher-unconfirmed" },
  );
  expect(
    stage(deviceStageTimeline(device([unconfirmed], "operations"), null, undefined), "install")
      .status,
  ).toBe("held");
  const rolledBack = hostOperation("install", installId, "rolled-back", {
    accepted: at("01:30"),
    updated: at("03:00"),
  });
  expect(
    stage(deviceStageTimeline(device([rolledBack], "operations"), null, undefined), "install"),
  ).toMatchObject({ status: "failed", durationMs: 90_000 });
});

it("prefers the latest operation of each kind and defaults to the latest stage with data", () => {
  const operations = [
    hostOperation("download", downloadId, "failed", {
      accepted: at("00:10"),
      updated: at("00:40"),
    }),
    hostOperation("download", "66666666-6666-4666-8666-666666666666", "completed", {
      accepted: at("01:00"),
      updated: at("02:00"),
    }),
  ];
  const view = deviceStageTimeline(device(operations, "operations"), null, undefined);
  expect(stage(view, "download")).toMatchObject({
    status: "done",
    operationId: "66666666-6666-4666-8666-666666666666",
  });
  expect(view.defaultStage).toBe("download");
});
