import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FleetHostStatus } from "@t3tools/contracts/jones/fleet-updates";
import type {
  JonesInstallPlan,
  JonesInstallPlanDevice,
  JonesInstallPlanHostOperation,
} from "@t3tools/contracts/jones/installPlan";
import type { JonesOperationReceipt } from "@t3tools/contracts/jones/jonesOperations";
import type { JonesUpdateState } from "@t3tools/contracts/jones/jonesUpdates";
import {
  allowsOperationRecovery,
  applyEdit,
  canSupersede,
  deviceHasRecoveryDuty,
  deviceSettled,
  deviceStagedReceipt,
  deviceState,
  evaluateDeviceJoinability,
  isPlanComplete,
  laptopSettled,
  matchPlanEnrollment,
  nextRunnerStep,
  operationOutstanding,
  planCompletion,
  planHasLaptopRecoveryDuty,
  selectability,
  startPlan,
  validateDirectiveEvidence,
  validateOperationEvidence,
  validateReceipt,
} from "./model.ts";

const now = "2026-10-27T05:00:00.000Z";
const env = EnvironmentId.make("host");
const laptop = EnvironmentId.make("laptop");
const id = "11111111-1111-4111-8111-111111111111";
const operationId = "22222222-2222-4222-8222-222222222222";
const source = "a".repeat(40);
const tree = "b".repeat(40);
const installed = "c".repeat(40);
const selection = { environmentId: env, label: "Host", route: "operations" as const };
const base = () =>
  startPlan({
    planId: id,
    origin: "update-button",
    target: {
      repository: "Jones-Systems/Jones-Code",
      sourceSha: source,
      sourceTree: tree,
      version: "new",
    },
    from: { version: "old", sourceSha: installed },
    laptopEnvironmentId: laptop,
    select: [selection],
    now,
  });
const opened = (): JonesInstallPlan => {
  const plan = base();
  return {
    ...plan,
    laptop: {
      ...plan.laptop,
      gate: {
        openedAt: now,
        basis: "plan-install",
        transactionId: "tx",
        activeGeneration: "generation",
        activeSource: source,
        activeTree: tree,
      },
    },
  };
};
const operation = (): JonesInstallPlanHostOperation => ({
  operationId,
  step: "download",
  lease: { claimant: "window:a", reservedAt: now, leaseUntil: "2026-10-27T05:02:00.000Z" },
  request: {
    kind: "operation-start",
    input: {
      operationId,
      environmentId: env,
      expectedInstalledSource: installed,
      action: { kind: "download-exact", targetSource: source },
      correlation: { planId: id, deviceKey: env },
    },
  },
});
const receipt = (phase: JonesOperationReceipt["phase"] = "accepted"): JonesOperationReceipt => {
  const request = operation().request;
  if (request.kind !== "operation-start") throw new Error("fixture");
  return { ...request.input, protocol: 1, phase, acceptedAt: now, updatedAt: now };
};
const state: JonesUpdateState = {
  source: "jones-actions",
  channel: "jones-main",
  phase: "no-new",
  environmentId: env,
  capability: { check: true, download: true, install: true, exactSource: true, operations: 1 },
  installedSource: { repository: "Jones-Systems/Jones-Code", sha: installed, tree },
  currentVersion: "old",
};

describe("install plan join eligibility", () => {
  const observation = { state, freshness: "fresh" as const };
  const device = { environmentId: env, canOperate: true, observation, fleetStatus: null };

  it("distinguishes unsupported, loading and stale status before checking permissions", () => {
    const withoutAccess = { ...device, canOperate: false };
    expect(
      evaluateDeviceJoinability({
        ...withoutAccess,
        observation: { state: null, freshness: "unsupported", message: "Unsupported fixture" },
      }),
    ).toEqual({
      selectable: false,
      code: "updates_unsupported",
      category: "capability",
      reason: "Unsupported fixture",
    });
    expect(
      evaluateDeviceJoinability({
        ...withoutAccess,
        observation: { state: null, freshness: "loading" },
      }),
    ).toMatchObject({ code: "status_loading", category: "info" });
    expect(selectability({ ...observation, freshness: "stale" })).toMatchObject({
      code: "status_stale",
      category: "info",
    });
    expect(selectability({ state: null, freshness: "fresh" })).toMatchObject({
      code: "status_stale",
      category: "info",
    });
  });

  it("identifies which capability or identity evidence is missing", () => {
    const { installedSource: _source, ...withoutSource } = state;
    const { environmentId: _id, ...withoutId } = state;
    expect(
      selectability({
        ...observation,
        state: { ...state, capability: { ...state.capability, install: false } },
      }),
    ).toMatchObject({ code: "missing_operations_capability", category: "capability" });
    expect(selectability({ ...observation, state: withoutSource })).toMatchObject({
      code: "missing_installed_source",
      category: "capability",
    });
    expect(selectability({ ...observation, state: withoutId })).toMatchObject({
      code: "missing_environment_id",
      category: "capability",
    });
    expect(
      selectability(observation, {
        operationProtocol: 1,
        environmentId: laptop,
        enrollment: null,
        update: state,
        operation: null,
      }),
    ).toMatchObject({ code: "identity_changed", category: "capability" });
    expect(evaluateDeviceJoinability({ ...device, environmentId: laptop })).toMatchObject({
      code: "identity_changed",
      category: "capability",
    });
  });

  it("distinguishes pending and failed enrollment reads from a known manual host", () => {
    expect(selectability(observation)).toMatchObject({
      code: "enrollment_pending",
      category: "info",
    });
    expect(
      evaluateDeviceJoinability({
        environmentId: env,
        canOperate: true,
        observation,
        fleetStatusState: "failed",
      }),
    ).toMatchObject({ code: "enrollment_read_failed", category: "info" });
    expect(
      selectability(
        { ...observation, state: { ...state, policy: { role: "follower", leaderSource: null } } },
        null,
      ),
    ).toMatchObject({ code: "following_enrollment_pending", category: "info" });
    expect(evaluateDeviceJoinability(device)).toEqual({ selectable: true, route: "operations" });
  });

  it.each([
    ["checking", "session_checking", "info"],
    ["check_failed", "session_check_failed", "info"],
    ["signed_out", "session_signed_out", "permission"],
    ["scope_missing", "permission_denied", "permission"],
    ["granted", "permission_denied", "permission"],
    [undefined, "permission_denied", "permission"],
  ] as const)("checks session access %s and requires canOperate", (access, code, category) => {
    const evaluation = evaluateDeviceJoinability({
      ...device,
      canOperate: false,
      ...(access === undefined ? {} : { sessionAccess: access }),
    });
    expect(evaluation).toMatchObject({ selectable: false, code, category });
    if (code === "permission_denied")
      expect(evaluation).toMatchObject({ reason: "This session cannot change updates." });
  });

  it("gives active work and recovery priority over missing device status", () => {
    expect(
      evaluateDeviceJoinability(undefined, { locked: true, recoveryHeld: true }),
    ).toMatchObject({
      code: "locked_active_work",
      category: "unresolved_work",
    });
    expect(
      evaluateDeviceJoinability(undefined, {
        recoveryHeld: true,
        recoveryMessage: "Review the fixture operation.",
      }),
    ).toMatchObject({
      code: "recovery_history_required",
      category: "unresolved_work",
      reason: "Review the fixture operation.",
    });
    expect(evaluateDeviceJoinability(undefined)).toMatchObject({
      code: "no_device_status",
      category: "info",
    });
  });
});

describe("install plan model", () => {
  it("requires matching ordinary and fleet identities and distinguishes null from a failed read", () => {
    const enrollment = {
      environmentId: env,
      enrollmentId: id,
      enabled: true,
      continueRunningThreads: false,
    };
    const fleet = {
      environmentId: env,
      operationProtocol: 1,
      enrollment,
      operation: null,
      update: state,
    } satisfies FleetHostStatus;
    const follower = { ...selection, route: "follower-operations" as const, enrollmentId: id };
    expect(matchPlanEnrollment(selection, state, null)).toBe("match");
    expect(matchPlanEnrollment(selection, state, undefined)).toBe("unknown");
    expect(matchPlanEnrollment(selection, state, fleet)).toBe("route-changed");
    expect(
      matchPlanEnrollment(selection, state, {
        ...fleet,
        enrollment: { ...enrollment, enabled: false },
      }),
    ).toBe("match");
    expect(
      matchPlanEnrollment(
        selection,
        { ...state, policy: { role: "follower", leaderSource: null } },
        null,
      ),
    ).toBe("unknown");
    expect(matchPlanEnrollment(follower, state, fleet)).toBe("match");
    expect(matchPlanEnrollment(follower, state, undefined)).toBe("unknown");
    expect(matchPlanEnrollment(follower, state, null)).toBe("unknown");
    for (const contradictory of [
      { ...fleet, environmentId: laptop },
      { ...fleet, update: { ...state, environmentId: laptop } },
      { ...fleet, enrollment: { ...enrollment, environmentId: laptop } },
    ]) {
      expect(matchPlanEnrollment(follower, state, contradictory)).toBe("identity-changed");
    }
    expect(matchPlanEnrollment(follower, { ...state, environmentId: laptop }, fleet)).toBe(
      "identity-changed",
    );
    const newEnrollment = { ...fleet, enrollment: { ...enrollment, enrollmentId: operationId } };
    expect(matchPlanEnrollment(follower, state, newEnrollment)).toBe("route-changed");
    expect(matchPlanEnrollment(follower, null, newEnrollment)).toBe("unknown");
    expect(matchPlanEnrollment(follower, null, fleet)).toBe("unknown");
  });

  it("keeps forward and protective operation authorization distinct", () => {
    const actions = ["read", "start", "fence", "stop"] as const;
    expect(actions.filter((action) => allowsOperationRecovery("match", action))).toEqual(actions);
    expect(actions.filter((action) => allowsOperationRecovery("route-changed", action))).toEqual([
      "read",
      "fence",
      "stop",
    ]);
    expect(
      actions.filter((action) => allowsOperationRecovery("identity-changed", action, true)),
    ).toEqual([]);
    expect(actions.filter((action) => allowsOperationRecovery("unknown", action))).toEqual([
      "read",
    ]);
    expect(actions.filter((action) => allowsOperationRecovery("unknown", action, true))).toEqual([
      "read",
      "fence",
    ]);
  });

  it("does not recover an earlier stage after retiring the replacement", () => {
    const first = { ...operation(), receipt: receipt("completed") };
    const replacement = {
      ...operation(),
      operationId: "33333333-3333-4333-8333-333333333333",
      receipt: { ...receipt("completed"), stageRetiredAt: now },
    };
    expect(deviceStagedReceipt([first])).toBe(first.receipt);
    expect(deviceStagedReceipt([first, replacement])).toBeUndefined();
  });

  it("finishes only the running-source observation when the launcher's attempt is unconfirmed", () => {
    const plan = opened();
    const install = {
      ...operation(),
      step: "install",
      receipt: { ...receipt("running"), code: "launcher-unconfirmed" },
    } as const;
    const withOperation = (operations: readonly JonesInstallPlanHostOperation[]) => ({
      ...plan,
      devices: [{ ...plan.devices[0]!, operations }],
    });
    const target = {
      ...state,
      installedSource: { repository: plan.target.repository, sha: source, tree },
    };
    const observed = new Map([[env, { freshness: "fresh" as const, state: target }]]);
    const pending = withOperation([install]);
    expect(isPlanComplete(pending)).toBe(false);
    expect(planCompletion(pending, observed, true)).toMatchObject({ completable: true });
    expect(
      planCompletion(
        withOperation([{ ...install, receipt: { ...install.receipt, updateId: operationId } }]),
        observed,
        true,
      ).completable,
    ).toBe(false);
    expect(
      planCompletion(
        withOperation([{ ...operation(), receipt: receipt("fenced") }]),
        observed,
        true,
      ).completable,
    ).toBe(true);
  });

  it("retains recovery for every potentially effective operation, independent of visible completion", () => {
    const plan = opened();
    const device = plan.devices[0]!;
    const download = operation();
    const staged = {
      ...download,
      receipt: {
        ...receipt("completed"),
        staged: {
          stagedHandle: "stage",
          sourceSha: source,
          sourceTree: tree,
          artifactId: 1,
          createdByOperation: true as const,
        },
      },
    };
    const installId = "33333333-3333-4333-8333-333333333333";
    if (download.request.kind !== "operation-start") throw new Error("fixture");
    const installInput = {
      ...download.request.input,
      operationId: installId,
      action: {
        kind: "install" as const,
        stagedHandle: "stage",
        currentVersion: "old",
        targetSource: source,
      },
    };
    const install: JonesInstallPlanHostOperation = {
      ...download,
      operationId: installId,
      step: "install",
      request: { kind: "operation-start", input: installInput },
      receipt: {
        ...installInput,
        protocol: 1,
        phase: "running",
        acceptedAt: now,
        updatedAt: now,
        code: "launcher-unconfirmed",
      },
    };
    const verified = {
      ...device,
      verifiedElsewhere: { version: plan.target.version, observedAt: Date.parse(now) },
      operations: [staged, install],
    };
    expect(deviceState(plan, verified)).toBe("updated-elsewhere");
    expect(isPlanComplete({ ...plan, devices: [verified] })).toBe(true);
    expect(deviceHasRecoveryDuty(verified)).toBe(true);
    expect(deviceHasRecoveryDuty({ ...verified, archivedOperationCount: 2 })).toBe(true);
    expect(deviceHasRecoveryDuty({ ...verified, operations: [staged] })).toBe(false);

    const fence = { lease: download.lease };
    const stop = { stopId: installId, lease: download.lease };
    const stopped = {
      ...receipt("stopped"),
      stop: { stopId: installId, requestedAt: now, result: "stopped" as const },
    };
    const { acceptedAt: _unaccepted, ...fenced } = receipt("fenced");
    for (const [operation, pending] of [
      [download, true],
      [{ ...download, fence }, true],
      [{ ...download, fence, receipt: fenced }, false],
      [{ ...download, stop, receipt: receipt("stop-requested") }, true],
      [{ ...download, stop, receipt: stopped }, false],
      [
        {
          ...download,
          receipt: { ...receipt("held"), jobId: installId, code: "cleanup-unconfirmed" },
        },
        true,
      ],
      [
        {
          ...install,
          receipt: { ...receipt("blocked"), ...installInput, code: "launcher-unreadable" },
        },
        true,
      ],
    ] as const)
      expect(deviceHasRecoveryDuty({ ...device, operations: [operation] })).toBe(pending);
    expect(deviceHasRecoveryDuty({ ...device, abandoning: true, operations: [staged] })).toBe(true);
    expect(
      deviceHasRecoveryDuty({ ...device, membership: "removed", operations: [download] }),
    ).toBe(true);
  });

  it("holds unresolved follower setup and releases a proved directive without demanding cleanup", () => {
    const plan = opened();
    const setup: JonesInstallPlanHostOperation = {
      ...operation(),
      step: "directive",
      request: {
        kind: "plan-directive",
        input: {
          directiveId: operationId,
          environmentId: env,
          enrollmentId: id,
          repository: plan.target.repository,
          expectedDirectiveId: null,
          targetSource: source,
          targetTree: tree,
        },
      },
    };
    const device: JonesInstallPlanDevice = {
      ...plan.devices[0]!,
      route: "follower-operations",
      enrollmentId: id,
      operations: [setup],
    };
    expect(deviceHasRecoveryDuty(device)).toBe(true);
    const applied = {
      ...setup,
      directive: {
        kind: "applied" as const,
        observedAt: now,
        directive: {
          directiveId: operationId,
          targetSource: source,
          targetTree: tree,
          mode: "manual-review" as const,
          issuedAt: now,
        },
      },
    };
    expect(deviceHasRecoveryDuty({ ...device, operations: [applied] })).toBe(false);
  });

  it("holds unsettled native Laptop work and stage retirement, and lets a paused gate stand alone", () => {
    const plan = opened();
    const paused: JonesInstallPlan = {
      ...plan,
      laptop: {
        ...plan.laptop,
        gateClosed: { at: now, reason: "blocked" },
        gatePause: true,
      },
    };
    expect(laptopSettled(paused)).toBe(false);
    expect(planHasLaptopRecoveryDuty(paused)).toBe(false);
    const download = { operationId, step: "download" as const, requestedAt: now };
    expect(
      planHasLaptopRecoveryDuty({ ...plan, laptop: { ...plan.laptop, operations: [download] } }),
    ).toBe(true);
    for (const [status, code, duty] of [
      ["completed", "staged", false],
      ["running", "copy-admitted", true],
      ["stop-requested", "copy-admitted", true],
      ["held", "copy-unconfirmed", true],
      ["failed", "native-unconfirmed", true],
    ] as const)
      expect(
        planHasLaptopRecoveryDuty({
          ...plan,
          laptop: {
            ...plan.laptop,
            operations: [{ ...download, result: { status, code, at: now } }],
          },
        }),
      ).toBe(duty);
    for (const status of ["pending", "unconfirmed", "retired"] as const)
      expect(
        planHasLaptopRecoveryDuty({
          ...plan,
          laptop: { ...plan.laptop, stageAbandonment: { operationId, handle: "stage", status } },
        }),
      ).toBe(status !== "retired");
  });

  it("uses the current membership for completion and locks a device reserved while Edit was open", () => {
    const plan = opened();
    expect(isPlanComplete(plan)).toBe(false);
    const removed = applyEdit(plan, { expectedRevision: 0, select: [], deselect: [env] }, now);
    expect(isPlanComplete(removed.plan)).toBe(true);
    expect(removed.applied[0]?.result).toBe("removed");
    const added = applyEdit(
      removed.plan,
      { expectedRevision: 1, select: [selection], deselect: [] },
      now,
    );
    expect(isPlanComplete(added.plan)).toBe(false);
    const raced = { ...plan, devices: [{ ...plan.devices[0]!, operations: [operation()] }] };
    expect(
      applyEdit(raced, { expectedRevision: 0, select: [], deselect: [env] }, now).applied[0]
        ?.result,
    ).toBe("locked-started");
    expect(
      applyEdit(added.plan, { expectedRevision: 0, select: [], deselect: [env] }, now).refused,
    ).toBe("stale-revision");
    expect(plan.devices[0]?.operations).toEqual([]);
  });

  it("settles Laptop-only from native gate and leaves staged, held and unknown work open", () => {
    const plan = opened();
    expect(isPlanComplete({ ...plan, devices: [] })).toBe(true);
    for (const phase of ["accepted", "running", "stop-requested", "held", "handed-off"] as const) {
      const device = {
        ...plan.devices[0]!,
        operations: [{ ...operation(), receipt: receipt(phase) }],
      };
      expect(deviceSettled(plan, device)).toBe(false);
      expect(isPlanComplete({ ...plan, devices: [device] })).toBe(false);
    }
    const staged = {
      ...receipt("completed"),
      staged: { stagedHandle: "stage", sourceSha: source, sourceTree: tree, artifactId: 1 },
    };
    expect(
      deviceState(plan, { ...plan.devices[0]!, operations: [{ ...operation(), receipt: staged }] }),
    ).toBe("staged");
    const unknown = { ...plan.devices[0]!, operations: [operation()] };
    expect(deviceState(plan, unknown, Date.parse(now) + 120001)).toBe("unknown");
    expect(deviceSettled(plan, unknown)).toBe(false);
    const genericBlocked = { ...state, phase: "blocked" as const };
    expect(
      nextRunnerStep(
        plan,
        unknown,
        { state: genericBlocked, freshness: "fresh" },
        null,
        Date.parse(now) + 120001,
      ).kind,
    ).toBe("claim-fence");
  });

  it("does not use an unchanged source, new revision, handoff or absence to settle unknown", () => {
    const plan = opened();
    const device = { ...plan.devices[0]!, operations: [operation()] };
    expect(
      nextRunnerStep(
        { ...plan, revision: 99 },
        device,
        {
          state: {
            ...state,
            revision: 0,
            installedSource: { ...state.installedSource!, sha: source },
          },
          freshness: "fresh",
        },
        null,
        Date.parse(now) + 120001,
      ),
    ).toEqual({ kind: "claim-fence", operationId });
    expect(deviceSettled(plan, device)).toBe(false);
    expect(
      deviceSettled(plan, {
        ...device,
        operations: [{ ...operation(), receipt: receipt("fenced") }],
      }),
    ).toBe(false);
  });

  it("requires request binding, monotone transitions, stable stage and terminal immutability", () => {
    const request = operation().request;
    if (request.kind !== "operation-start") throw new Error("fixture");
    const accepted = receipt();
    const running = { ...accepted, phase: "running" as const, jobId: operationId };
    expect(validateReceipt(request.input, accepted)).toBe(true);
    expect(validateReceipt(accepted, running)).toBe(true);
    for (const forged of [
      { ...running, environmentId: laptop },
      { ...running, correlation: { planId: operationId, deviceKey: env } },
      { ...running, expectedInstalledSource: source },
      { ...running, action: { kind: "download-exact" as const, targetSource: tree } },
    ])
      expect(validateReceipt(accepted, forged)).toBe(false);
    expect(validateReceipt(running, accepted)).toBe(false);
    const { acceptedAt: _accepted, ...withoutAcceptance } = running;
    expect(validateReceipt(running, { ...withoutAcceptance, phase: "fenced" })).toBe(false);
    expect(validateReceipt(running, { ...running, phase: "completed" })).toBe(false);
    const completed: JonesOperationReceipt = {
      ...running,
      phase: "completed",
      staged: { stagedHandle: "stage", sourceSha: source, sourceTree: tree, artifactId: 1 },
    };
    expect(validateReceipt(running, completed)).toBe(true);
    expect(validateReceipt(completed, completed)).toBe(true);
    expect(validateReceipt(completed, { ...completed, phase: "running" })).toBe(false);
    expect(
      validateReceipt(completed, {
        ...completed,
        staged: { ...completed.staged!, stagedHandle: "other" },
      }),
    ).toBe(false);
  });

  it("compares every admission field and requires ledger evidence to replace provisional unsupported", () => {
    const reserved = operation();
    if (reserved.request.kind !== "operation-start") throw new Error("fixture");
    const admission = {
      kind: "follower",
      enrollmentId: id,
      directiveId: operationId,
      targetSource: source,
      targetTree: tree,
    } as const;
    const input = { ...reserved.request.input, admission };
    const provisional: JonesOperationReceipt = {
      ...input,
      protocol: 1,
      phase: "refused",
      code: "unsupported",
      updatedAt: "2026-10-27T05:01:01.000Z",
    };
    const retained: JonesOperationReceipt = {
      ...receipt("completed"),
      admission: {
        targetTree: tree,
        targetSource: source,
        directiveId: operationId,
        enrollmentId: id,
        kind: "follower",
      },
      staged: { stagedHandle: "stage", sourceSha: source, sourceTree: tree, artifactId: 1 },
    };
    const { admission: _binding, ...unbound } = retained;
    expect(validateReceipt(input, provisional)).toBe(true);
    expect(operationOutstanding({ ...reserved, receipt: provisional })).toBe(true);
    expect(
      operationOutstanding({ ...reserved, receipt: provisional, unsupportedReceiptVerified: true }),
    ).toBe(false);
    expect(validateOperationEvidence(input, provisional)).toBe(false);
    expect(validateOperationEvidence(input, provisional, { ledgerRead: true })).toBe(true);
    expect(validateOperationEvidence(provisional, retained)).toBe(false);
    expect(validateOperationEvidence(provisional, retained, { ledgerRead: true })).toBe(true);
    expect(
      validateOperationEvidence(
        provisional,
        { ...retained, phase: "running" },
        { ledgerRead: true },
      ),
    ).toBe(true);
    for (const different of [
      unbound,
      { ...retained, admission: { kind: "ordinary" as const } },
      { ...retained, admission: { ...admission, enrollmentId: operationId } },
      { ...retained, admission: { ...admission, directiveId: id } },
      { ...retained, admission: { ...admission, targetSource: installed } },
      { ...retained, admission: { ...admission, targetTree: source } },
      { ...retained, updatedAt: "unknown" },
      { ...retained, updatedAt: "2026-10-27T04:59:59.000Z" },
    ])
      expect(validateOperationEvidence(provisional, different, { ledgerRead: true })).toBe(false);
    expect(validateReceipt(reserved.request.input, retained)).toBe(false);
    expect(
      validateReceipt({ ...provisional, jobId: operationId }, retained, { ledgerRead: true }),
    ).toBe(false);
    const conflict = { ...provisional, code: "operation-conflict" };
    expect(validateReceipt(conflict, conflict)).toBe(true);
    expect(validateOperationEvidence(input, conflict, { ledgerRead: true })).toBe(false);
    expect(validateReceipt(conflict, retained, { ledgerRead: true })).toBe(false);
    expect(validateReceipt(retained, { ...retained, phase: "running" }, { ledgerRead: true })).toBe(
      false,
    );
  });

  it("requires an exact install outcome; failure retains the reviewed stage", () => {
    const plan = opened();
    const install = {
      ...receipt(),
      action: {
        kind: "install" as const,
        stagedHandle: "stage",
        currentVersion: "old",
        targetSource: source,
      },
    };
    const request = {
      operationId,
      environmentId: env,
      action: install.action,
      expectedInstalledSource: installed,
      ...(install.correlation === undefined ? {} : { correlation: install.correlation }),
    };
    expect(validateReceipt(request, { ...install, phase: "completed" })).toBe(false);
    const completed: JonesOperationReceipt = {
      ...install,
      phase: "completed",
      updateId: operationId,
      outcome: { status: "committed", fromVersion: "old", targetVersion: "new" },
    };
    expect(validateReceipt(request, completed)).toBe(true);
    for (const phase of ["refused", "failed", "interrupted"] as const)
      expect(
        deviceState(plan, {
          ...plan.devices[0]!,
          operations: [{ ...operation(), step: "install", receipt: { ...install, phase } }],
        }),
      ).toBe("staged");
    expect(
      deviceSettled(plan, {
        ...plan.devices[0]!,
        operations: [{ ...operation(), step: "install", receipt: completed }],
      }),
    ).toBe(true);
  });

  it("keeps Stop requested pending and a too-late Stop staged; accepts only a bound preacceptance fence", () => {
    const plan = opened();
    const requested = { ...receipt("stop-requested"), stop: { stopId: id, requestedAt: now } };
    expect(
      deviceSettled(plan, {
        ...plan.devices[0]!,
        operations: [{ ...operation(), receipt: requested }],
      }),
    ).toBe(false);
    const completed: JonesOperationReceipt = {
      ...requested,
      phase: "completed",
      stop: { ...requested.stop, result: "too-late" },
      staged: { stagedHandle: "stage", sourceSha: source, sourceTree: tree, artifactId: 1 },
    };
    expect(validateReceipt(requested, completed)).toBe(true);
    expect(
      deviceState(plan, {
        ...plan.devices[0]!,
        operations: [{ ...operation(), receipt: completed }],
      }),
    ).toBe("staged");
    const intent = operation().request;
    if (intent.kind !== "operation-start") throw new Error("fixture");
    const fenced: JonesOperationReceipt = {
      ...intent.input,
      protocol: 1,
      phase: "fenced",
      updatedAt: now,
    };
    expect(validateReceipt(intent.input, fenced)).toBe(true);
    expect(
      validateReceipt(intent.input, {
        ...fenced,
        expectedInstalledSource: "0".repeat(40),
        action: { kind: "download-exact", targetSource: "0".repeat(40) },
      }),
    ).toBe(false);
  });

  it("adds the first late host Stop to a completed download without rewriting final evidence", () => {
    const staged = { stagedHandle: "stage", sourceSha: source, sourceTree: tree, artifactId: 1 };
    const completed: JonesOperationReceipt = { ...receipt("completed"), staged };
    const requestedAt = "2026-10-27T05:01:00.000Z";
    const stop = {
      stopId: "33333333-3333-4333-8333-333333333333",
      requestedAt,
      result: "too-late",
    } as const;
    const annotated = { ...completed, stop, updatedAt: "2026-10-27T05:01:01.000Z" };
    expect(validateReceipt(completed, annotated)).toBe(true);
    expect(validateReceipt(annotated, annotated)).toBe(true);
    for (const candidate of [
      { ...annotated, operationId: id },
      { ...annotated, environmentId: laptop },
      { ...annotated, correlation: { planId: operationId, deviceKey: env } },
      { ...annotated, staged: { ...staged, stagedHandle: "different-stage" } },
      { ...annotated, message: "changed completion evidence" },
      { ...annotated, phase: "stopped" as const },
      { ...annotated, updatedAt: now },
      { ...annotated, stop: { ...stop, requestedAt: "2026-10-27T04:59:59.000Z" } },
      { ...annotated, stop: { ...stop, result: "not-stoppable-phase" as const } },
    ]) {
      expect(validateReceipt(completed, candidate)).toBe(false);
    }
    expect(validateReceipt(annotated, { ...annotated, stop: { ...stop, stopId: id } })).toBe(false);
    expect(validateReceipt(annotated, completed)).toBe(false);
  });

  it("retains the first Stop refusal added to an already failed download", () => {
    const failed = receipt("failed");
    const stop = {
      stopId: id,
      requestedAt: "2026-10-27T05:01:00.000Z",
      result: "not-stoppable-phase",
    } as const;
    const annotated = { ...failed, stop, updatedAt: "2026-10-27T05:01:01.000Z" };
    expect(validateReceipt(failed, annotated)).toBe(true);
    expect(
      validateReceipt(annotated, { ...annotated, stop: { ...stop, stopId: operationId } }),
    ).toBe(false);
    expect(validateReceipt(failed, { ...annotated, stop: { ...stop, result: "too-late" } })).toBe(
      false,
    );
  });

  it("composes late Stop and owned-stage retirement while preserving both once recorded", () => {
    const staged = {
      stagedHandle: "owned-stage",
      sourceSha: source,
      sourceTree: tree,
      artifactId: 1,
      createdByOperation: true,
    } as const;
    const completed: JonesOperationReceipt = { ...receipt("completed"), staged };
    const stop = {
      stopId: id,
      requestedAt: "2026-10-27T05:01:00.000Z",
      result: "too-late",
    } as const;
    const stopped = { ...completed, stop, updatedAt: "2026-10-27T05:01:01.000Z" };
    const retired = {
      ...completed,
      stageRetiredAt: "2026-10-27T05:02:00.000Z",
      updatedAt: "2026-10-27T05:02:01.000Z",
    };
    const combined = { ...retired, stop };
    const retiredThenStopped = {
      ...retired,
      stop: { ...stop, requestedAt: "2026-10-27T05:03:00.000Z" },
      updatedAt: "2026-10-27T05:03:01.000Z",
    };
    expect(validateReceipt(completed, stopped)).toBe(true);
    expect(validateReceipt(completed, retired)).toBe(true);
    expect(validateReceipt(completed, combined)).toBe(true);
    expect(validateReceipt(stopped, combined)).toBe(true);
    expect(validateReceipt(retired, retiredThenStopped)).toBe(true);
    expect(validateReceipt(stopped, { ...combined, stop: { ...stop, stopId: operationId } })).toBe(
      false,
    );
    expect(validateReceipt(retired, { ...retiredThenStopped, stageRetiredAt: now })).toBe(false);
    for (const stageRetiredAt of ["invalid", "2026-10-27T05:02:02.000Z"]) {
      expect(validateReceipt(completed, { ...combined, stageRetiredAt })).toBe(false);
    }
    expect(validateReceipt(stopped, { ...combined, stageRetiredAt: now })).toBe(false);
    expect(
      validateReceipt(completed, { ...combined, staged: { ...staged, stagedHandle: "other" } }),
    ).toBe(false);
  });

  it("settles unstarted followers only after a proven Laptop failure, with no outstanding leases", () => {
    const plan = base();
    expect(laptopSettled(plan)).toBe(false);
    const failed: JonesInstallPlan = {
      ...plan,
      laptop: {
        ...plan.laptop,
        operations: [
          {
            operationId,
            step: "download",
            requestedAt: now,
            result: { status: "failed", at: now },
          },
        ],
      },
    };
    expect(deviceState(failed, failed.devices[0]!)).toBe("not-started");
    expect(isPlanComplete(failed)).toBe(true);
    expect(
      isPlanComplete({
        ...failed,
        devices: [{ ...failed.devices[0]!, operations: [operation()] }],
      }),
    ).toBe(false);
    expect(canSupersede(plan)).toBe(true);
    expect(
      canSupersede({ ...failed, devices: [{ ...failed.devices[0]!, operations: [operation()] }] }),
    ).toBe(false);
  });

  it("requires directive negotiation for enrolled hosts and exact evidence after CAS", () => {
    const input = {
      directiveId: operationId,
      enrollmentId: id,
      environmentId: env,
      repository: "Jones-Systems/Jones-Code" as const,
      targetSource: source,
      targetTree: tree,
      expectedDirectiveId: null,
    };
    const status = {
      operationProtocol: 1 as const,
      planDirectiveProtocol: 1 as const,
      environmentId: env,
      enrollment: {
        enrollmentId: id,
        environmentId: env,
        enabled: true,
        continueRunningThreads: false,
      },
      operation: null,
      update: state,
      follower: {
        protocol: 1 as const,
        state: "waiting-for-leader" as const,
        leaderSource: null,
        planDirective: {
          directiveId: operationId,
          targetSource: source,
          targetTree: tree,
          issuedAt: now,
          mode: "manual-review" as const,
        },
      },
    };
    expect(selectability({ state, freshness: "fresh" }, status)).toMatchObject({
      selectable: true,
      route: "follower-operations",
    });
    const { planDirectiveProtocol: _protocol, ...legacyStatus } = status;
    expect(selectability({ state, freshness: "fresh" }, legacyStatus)).toMatchObject({
      selectable: false,
      code: "missing_directive_support",
      category: "capability",
    });
    expect(selectability({ state, freshness: "stale" }, status).selectable).toBe(false);
    expect(validateDirectiveEvidence(input, status)).toBe(true);
    expect(validateDirectiveEvidence(input, { ...status, environmentId: laptop })).toBe(false);
    expect(
      validateDirectiveEvidence(input, {
        ...status,
        follower: {
          ...status.follower,
          planDirective: { ...status.follower.planDirective, targetTree: source },
        },
      }),
    ).toBe(false);
  });

  it("waits for exact follower enrollment before claiming a directive", () => {
    const plan = opened();
    const device: JonesInstallPlanDevice = {
      ...plan.devices[0]!,
      route: "follower-operations",
      enrollmentId: id,
    };
    const observation = { state, freshness: "fresh" as const };
    const status = {
      operationProtocol: 1 as const,
      planDirectiveProtocol: 1 as const,
      environmentId: env,
      enrollment: {
        enrollmentId: id,
        environmentId: env,
        enabled: true,
        continueRunningThreads: false,
      },
      operation: null,
      update: state,
    };
    for (const missing of [null, undefined]) {
      expect(nextRunnerStep(plan, device, observation, missing, Date.parse(now)).kind).toBe("wait");
    }
    expect(
      nextRunnerStep(plan, device, observation, { ...status, enrollment: null }, Date.parse(now))
        .kind,
    ).toBe("wait");
    expect(
      nextRunnerStep(
        plan,
        device,
        observation,
        { ...status, enrollment: { ...status.enrollment, enrollmentId: operationId } },
        Date.parse(now),
      ).kind,
    ).toBe("wait");
    expect(nextRunnerStep(plan, device, observation, status, Date.parse(now))).toEqual({
      kind: "claim-directive",
      enrollmentId: id,
      expectedDirectiveId: null,
    });
    const previous = {
      directiveId: operationId,
      targetSource: source,
      targetTree: tree,
      mode: "manual-review" as const,
      issuedAt: now,
    };
    expect(
      nextRunnerStep(
        plan,
        device,
        observation,
        {
          ...status,
          follower: {
            protocol: 1,
            leaderSource: null,
            state: "waiting-for-leader",
            planDirective: previous,
          },
        },
        Date.parse(now),
      ),
    ).toEqual({ kind: "claim-directive", enrollmentId: id, expectedDirectiveId: operationId });
  });

  it("persists autoInstall on start/edit (including locked devices) and only auto-installs once per download", () => {
    const base = opened();
    const withStaged = {
      ...base,
      devices: [
        {
          ...base.devices[0]!,
          operations: [
            {
              ...operation(),
              receipt: {
                ...receipt("completed"),
                staged: {
                  stagedHandle: "stage-1",
                  sourceSha: source,
                  sourceTree: tree,
                  artifactId: 1,
                },
              },
            },
          ],
        },
      ],
    };
    const stagedState = {
      source: "jones-actions" as const,
      channel: "jones-main" as const,
      environmentId: env,
      phase: "staged" as const,
      currentVersion: "1.0.0",
      stagedHandle: "stage-1",
      installedSource: { repository: "Jones-Systems/Jones-Code" as const, sha: installed, tree },
      provenance: {
        repository: "Jones-Systems/Jones-Code" as const,
        sourceSha: source,
        sourceTree: tree,
        workflow: "w",
        runId: 1,
        runAttempt: 1,
        artifactId: 1,
        artifactDigest: "1".repeat(64),
        platform: "linux" as const,
        architecture: "x64" as const,
      },
      capability: {
        check: true,
        download: true,
        install: true,
        exactSource: true,
        operations: 1 as const,
      },
    };
    const observation = { state: stagedState, freshness: "fresh" as const };
    // Without autoInstall, runner waits for manual install.
    expect(
      nextRunnerStep(withStaged, withStaged.devices[0]!, observation, null, Date.parse(now)).kind,
    ).toBe("wait");
    // Locked (staged) device still allows toggling autoInstall via applyEdit.
    const edited = applyEdit(
      withStaged,
      {
        expectedRevision: withStaged.revision,
        select: [],
        deselect: [],
        autoInstall: [{ environmentId: env, autoInstall: true }],
      },
      now,
    );
    expect(edited.refused).toBeUndefined();
    expect(edited.plan.revision).toBe(withStaged.revision + 1);
    expect(edited.plan.devices[0]?.autoInstall).toBe(true);
    expect(
      nextRunnerStep(edited.plan, edited.plan.devices[0]!, observation, null, Date.parse(now)),
    ).toEqual({
      kind: "claim-install",
      stagedHandle: "stage-1",
      currentVersion: "1.0.0",
      expectedInstalledSource: installed,
    });
    // After a failed install attempt for this download, autoInstall does not loop.
    const afterFailedInstall = {
      ...edited.plan,
      devices: [
        {
          ...edited.plan.devices[0]!,
          operations: [
            ...edited.plan.devices[0]!.operations,
            {
              ...operation(),
              operationId: id,
              step: "install" as const,
              receipt: {
                ...receipt("failed"),
                operationId: id,
                action: {
                  kind: "install" as const,
                  stagedHandle: "stage-1",
                  currentVersion: "1.0.0",
                  targetSource: source,
                },
              },
            },
          ],
        },
      ],
    };
    expect(
      nextRunnerStep(
        afterFailedInstall,
        afterFailedInstall.devices[0]!,
        observation,
        null,
        Date.parse(now),
      ).kind,
    ).toBe("wait");
  });
});
