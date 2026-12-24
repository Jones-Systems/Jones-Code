import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { JonesInstallPlanHostOperation } from "@t3tools/contracts/jones/installPlan";
import type { JonesUpdateState } from "@t3tools/contracts/jones/jonesUpdates";
import { describe, expect, it } from "vite-plus/test";
import {
  buildInstallStatusDiagnosticReport,
  formatInstallStatusDiagnosticReport,
} from "./diagnosticReport.ts";
import { startPlan } from "./model.ts";
import { deviceStageTimeline } from "./stages.ts";

const laptop = EnvironmentId.make("laptop");
const mini = EnvironmentId.make("mini-env");
const extra = EnvironmentId.make("other-env");
const planId = "10000000-0000-4000-8000-000000000001";
const failedId = "10000000-0000-4000-8000-000000000002";
const selectedId = "10000000-0000-4000-8000-000000000003";
const at = "2026-12-08T13:00:00.000Z";
const now = Date.parse(at);
const installed = "a".repeat(40);
const staged = "b".repeat(40);
const target = "c".repeat(40);
const artifactUrl = "https://artifacts.invalid/download?signature=artifact-secret";
const handle = "secret-stage-handle";
const cleanup = "secret-recovery-token";
const message = "Preparation exit or cleanup is unproved";

const receipt = {
  protocol: 1 as const,
  operationId: failedId,
  environmentId: mini,
  action: {
    kind: "install" as const,
    currentVersion: "1",
    targetSource: target,
    stagedHandle: handle,
  },
  expectedInstalledSource: installed,
  phase: "held" as const,
  acceptedAt: at,
  updatedAt: at,
  code: "cleanup-unconfirmed",
  message,
  staged: { stagedHandle: handle, sourceSha: staged, sourceTree: "d".repeat(40), artifactId: 1 },
  recoveryToken: cleanup,
};
const attempt: JonesInstallPlanHostOperation = {
  operationId: failedId,
  step: "install",
  request: { kind: "operation-start", input: receipt },
  lease: { claimant: "fixture", reservedAt: at, leaseUntil: at },
  receipt,
};
const selectedAttempt: JonesInstallPlanHostOperation = {
  ...attempt,
  operationId: selectedId,
  step: "download",
  receipt: {
    ...receipt,
    operationId: selectedId,
    action: { kind: "download-exact", targetSource: target },
  },
};
const basePlan = startPlan({
  planId,
  origin: "update-button",
  target: {
    repository: "Jones-Systems/Jones-Code",
    sourceSha: target,
    sourceTree: target,
    version: "3",
  },
  from: { version: "1", sourceSha: installed },
  laptopEnvironmentId: laptop,
  select: [{ environmentId: mini, label: "Mini", route: "operations" }],
  now: at,
});
const member = { ...basePlan.devices[0]!, operations: [selectedAttempt, attempt] };
const plan = { ...basePlan, devices: [member] };
const provenance = {
  repository: "Jones-Systems/Jones-Code" as const,
  sourceSha: staged,
  sourceTree: staged,
  version: "2",
  workflow: "fixture",
  runId: 1,
  runAttempt: 1,
  artifactId: 1,
  artifactDigest: staged,
  platform: "darwin" as const,
  architecture: "arm64" as const,
  signedUrl: artifactUrl,
};
const state: JonesUpdateState = {
  source: "jones-actions",
  channel: "jones-main",
  phase: "blocked",
  environmentId: mini,
  currentVersion: "1",
  installedSource: { repository: "Jones-Systems/Jones-Code", sha: installed, tree: installed },
  capability: { check: true, download: true, install: true },
  provenance,
  stagedHandle: handle,
  operation: receipt,
  progress: {
    schema: 1,
    kind: "install",
    operationId: failedId,
    phase: "failed",
    stepIndex: 1,
    stepCount: 1,
    stepKey: "prepare",
    stepLabel: "Preparing installation",
    startedAt: at,
    updatedAt: at,
    reportedAt: at,
    stepStartedAt: at,
    error: { code: "cleanup-unconfirmed", message },
  },
};
const miniRow = {
  environmentId: mini,
  label: "Mini",
  phase: "held",
  tone: "warning",
  headline: "Cleanup unconfirmed",
  detail: message,
  operationId: failedId,
  hasRecoveryDuty: true,
  heardAt: now,
  lastObservedAt: at,
  observation: { observation: { state, freshness: "fresh" as const }, canOperate: true },
  stages: deviceStageTimeline(member, state, now, { now, targetSource: target }),
};
const input = {
  now,
  viewKind: "current" as const,
  headline: "Needs review",
  verdict: "recovery",
  plan,
  focusedDevice: null,
  pollHealth: { [mini]: { failures: 2, lastSuccessAt: now } },
  laptop: {
    phase: "preview",
    headline: "Available",
    tone: "info",
    desktop: null,
    readOnly: false,
    evidence: {
      environmentId: laptop,
      observedAt: at,
      activeVersion: "1",
      activeSource: installed,
      activationBlocked: false,
    },
  },
  devices: [
    miniRow,
    { environmentId: extra, label: "VPS", headline: "Not in plan", tone: "neutral" },
  ],
};

describe("Install Status diagnostics", () => {
  it("copies an overview with distinct build roles and each visible device", () => {
    const report = buildInstallStatusDiagnosticReport(input);
    expect(report).toMatchObject({
      schema: 1,
      capturedAt: at,
      scope: "overview",
      viewKind: "current",
      plan: { planId },
      pollHealth: [{ environmentId: mini, failures: 2, lastSuccessAt: now }],
      laptop: {
        label: "Laptop",
        freshness: "fresh",
        builds: { running: { sourceSha: installed } },
      },
      devices: [
        {
          label: "Mini",
          builds: {
            running: { sourceSha: installed },
            offered: null,
            staged: { sourceSha: staged },
            target: { sourceSha: target },
          },
        },
        { label: "VPS", membership: "out_of_plan", freshness: "unavailable" },
      ],
      suggestedCommands: ["t3 jones updates inspect"],
    });
  });

  it("includes Laptop evidence and concise sibling status", () => {
    expect(buildInstallStatusDiagnosticReport({ ...input, focusedDevice: "laptop" })).toMatchObject(
      {
        scope: "device",
        device: { label: "Laptop", cleanupInspection: { status: "not_fetched" } },
        siblings: [{ label: "Mini", headline: "Cleanup unconfirmed" }, { label: "VPS" }],
        suggestedCommands: ["t3 jones updates inspect"],
      },
    );
  });

  it("copies bounded join evidence for blocked and recovered peers, including Laptop's siblings", () => {
    const blocker = {
      code: "enrollment_read_failed" as const,
      category: "info" as const,
      reason:
        "Device is online, but couldn't read its update enrollment status. Choose Refresh now.",
      firstSeenAt: at,
      lastSeenAt: at,
    };
    const cleared = { ...blocker, clearedAt: "2026-12-08T13:01:00.000Z" };
    const supportedState = {
      ...state,
      capability: { ...state.capability, operations: 1 as const },
    };
    const failed = {
      ...miniRow,
      headline: "Can't verify",
      detail: blocker.reason,
      joinCode: blocker.code,
      joinCategory: blocker.category,
      joinReason: blocker.reason,
      lastJoinBlock: blocker,
      observation: {
        observation: { state: supportedState, freshness: "fresh" as const },
        canOperate: true,
        sessionAccess: "granted" as const,
        fleetStatusState: "failed" as const,
      },
    };
    const recovered = {
      environmentId: extra,
      label: "VPS",
      headline: "Not in plan",
      tone: "neutral",
      lastJoinBlock: { ...cleared, reason: `Raw transport value ${artifactUrl}` },
      observation: {
        ...failed.observation,
        observation: {
          state: { ...supportedState, environmentId: extra },
          freshness: "fresh" as const,
        },
        fleetStatus: null,
        fleetStatusState: "ready" as const,
      },
    };
    const overview = buildInstallStatusDiagnosticReport({ ...input, devices: [failed, recovered] });
    expect(overview).toMatchObject({
      devices: [
        {
          joinStatus: {
            selectable: false,
            code: blocker.code,
            category: blocker.category,
            reason: blocker.reason,
            sessionAccess: "granted",
            fleetStatusState: "failed",
            lastBlocked: blocker,
          },
        },
        {
          joinStatus: {
            selectable: true,
            fleetStatusState: "ready",
            lastBlocked: { ...cleared, reason: "[redacted]" },
          },
        },
      ],
    });
    const laptopReport = buildInstallStatusDiagnosticReport({
      ...input,
      focusedDevice: "laptop",
      devices: [failed, recovered],
    });
    expect(laptopReport).toMatchObject({
      siblings: [
        {
          label: "Mini",
          detail: blocker.reason,
          joinStatus: { code: blocker.code, lastBlocked: blocker },
        },
        {
          label: "VPS",
          joinStatus: { selectable: true, lastBlocked: { clearedAt: cleared.clearedAt } },
        },
      ],
    });
    expect(formatInstallStatusDiagnosticReport(laptopReport)).not.toContain(artifactUrl);
  });

  it("keeps the selected historical attempt and its cleanup proof apart from the latest stage", () => {
    const report = buildInstallStatusDiagnosticReport({
      ...input,
      viewKind: "archive",
      focusedDevice: mini,
      devices: [
        {
          ...miniRow,
          selectedAttempt,
          cleanupInspection: { operationId: selectedId, status: "unproved" },
        },
      ],
    });
    expect(report).toMatchObject({
      scope: "device",
      viewKind: "archive",
      device: {
        phase: "held",
        headline: "Cleanup unconfirmed",
        detail: message,
        cleanupInspection: { status: "not_fetched" },
        selectedAttempt: {
          operationId: selectedId,
          step: "download",
          receipt: { operationId: selectedId },
          cleanupInspection: { status: "unproved" },
        },
        stageTimeline: {
          stages: expect.arrayContaining([
            expect.objectContaining({ key: "install", operationId: failedId }),
          ]),
        },
      },
      suggestedCommands: [`t3 jones updates inspect --device ${mini} --operation-id ${selectedId}`],
    });
    const output = formatInstallStatusDiagnosticReport(report);
    expect(output).toContain("Scope: Mini (archive)");
    expect(output).toContain(message);
    expect(output).toContain("```json");
    for (const privateValue of [
      "recoveryToken",
      "stagedHandle",
      handle,
      cleanup,
      artifactUrl,
      '"request":',
      '"review":',
    ])
      expect(output).not.toContain(privateValue);
  });

  it("labels stale preview observations and removes URLs and credentials echoed in free text", () => {
    const report = buildInstallStatusDiagnosticReport({
      ...input,
      viewKind: "preview",
      devices: [
        {
          ...miniRow,
          detail: `Authorization: Bearer fixture-secret`,
          observation: {
            observation: {
              state: { ...state, operation: { ...receipt, message: artifactUrl } },
              freshness: "stale",
            },
            canOperate: false,
          },
        },
      ],
    });
    expect(report).toMatchObject({
      viewKind: "preview",
      devices: [{ freshness: "stale", detail: "[redacted]", receipt: { message: "[redacted]" } }],
    });
    expect(formatInstallStatusDiagnosticReport(report)).not.toMatch(
      /artifact-secret|fixture-secret/,
    );
  });

  it.each([
    ['{"recoveryToken":"opaque-value"}', "[redacted]"],
    ['{"access_token":"opaque-value"}', "[redacted]"],
    ['{"oauth_token":"opaque-value"}', "[redacted]"],
    ['{"clientSecret":"opaque-value"}', "[redacted]"],
    ['{"stagedHandle":"opaque-value"}', "[redacted]"],
    ["'sessionToken' = 'opaque-value'", "[redacted]"],
    ["mount=/Users/mjones/private", "[host path omitted]"],
    ["path:/tmp/stage", "[host path omitted]"],
    ["dirs=none,/var/folders/private", "[host path omitted]"],
    ["dirs=[/tmp/stage]", "[host path omitted]"],
    ["dir=C:\\private", "[host path omitted]"],
    ["device=/dev/disk4s1", "[host path omitted]"],
    ["/dev/disk4", "/dev/disk4"],
    ["device=/dev/disk4", "device=/dev/disk4"],
    ['{"device":"/dev/disk4"}', '{"device":"/dev/disk4"}'],
    ["devices=[/dev/disk4,/dev/disk5]", "devices=[/dev/disk4,/dev/disk5]"],
  ])("sanitizes diagnostic detail %s", (detail, expected) => {
    const report = buildInstallStatusDiagnosticReport({
      ...input,
      devices: [{ ...miniRow, detail }],
    });
    expect(report).toMatchObject({ devices: [{ detail: expected }] });
  });
});
