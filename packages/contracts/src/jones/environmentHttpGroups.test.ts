import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import { EnvironmentId, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { JonesBuildStartedAt } from "./fleetUpdates/source.ts";
import {
  JonesBoundOperationFenceInput,
  JonesBoundOperationStartInput,
  JonesLegacyOperationFenceInput,
  JonesLegacyOperationStartInput,
  JonesOperationReceipt,
  JonesOperationReadResult,
  JonesRecoveryPreflight,
} from "./jonesOperations.ts";

import { EnvironmentHttpConflictError } from "../environmentConnectHttp.ts";
import { EnvironmentAuthenticatedAuth, EnvironmentHttpApi } from "../environmentHttp.ts";
import {
  JonesNativePrepareInput,
  JonesQuitPreparation,
  JonesUpdateCapability,
  JonesUpdateExactInput,
  JonesUpdateInstallInput,
  JonesUpdateState,
  JonesUpdateReconcileInput,
  JonesUpdateRecordRetiredInput,
} from "./jonesUpdates.ts";

const decodeUpdateInstall = Schema.decodeSync(JonesUpdateInstallInput);
const decodeUpdateCapability = Schema.decodeSync(JonesUpdateCapability);

// The public API metadata is also consumed by independently upgraded clients.
// Keep the Jones routes and authentication identity stable through relocation.
describe("Jones environment HTTP registration", () => {
  it("preserves the environment group order", () => {
    expect(Object.keys(EnvironmentHttpApi.groups)).toEqual([
      "providerQueue",
      "queueDispatch",
      "voiceReview",
      "hostStatus",
      "workQueueMetadata",
      "settlementOrigins",
      "settlementRestore",
      "metadata",
      "auth",
      "mcpOAuth",
      "orchestration",
      "pullRequests",
      "workstreams",
      "preview",
      "projects",
      "voice",
      "connect",
      "jonesUpdates",
      "jonesFleetUpdates",
      "remoteAdmission",
      "remoteAdmissionReview",
      "requestManagement",
      "workstreamsPersonal",
      "jonesImportedHistory",
      "webhooks",
      "peerLink",
      "errorDesk",
    ]);
  });

  it("preserves Jones route methods, paths, and authentication on every endpoint", () => {
    const groups = EnvironmentHttpApi.groups;
    const routes = [
      ...Object.values(groups.voiceReview.endpoints),
      ...Object.values(groups.hostStatus.endpoints),
      ...Object.values(groups.workQueueMetadata.endpoints),
      ...Object.values(groups.settlementOrigins.endpoints),
      ...Object.values(groups.settlementRestore.endpoints),
      ...Object.values(groups.workstreams.endpoints),
      ...Object.values(groups.workstreamsPersonal.endpoints),
      ...Object.values(groups.jonesUpdates.endpoints),
      ...Object.values(groups.requestManagement.endpoints),
      ...Object.values(groups.errorDesk.endpoints),
    ];
    expect(routes.map(({ identifier, method, path }) => [identifier, method, path])).toEqual([
      ["recent", "GET", "/api/voice-review/recent"],
      ["registrySnapshot", "GET", "/api/voice-review/registry/snapshot"],
      ["registryWorkstreams", "GET", "/api/voice-review/registry/workstreams"],
      ["registryEvents", "GET", "/api/voice-review/registry/events"],
      ["correctAssociation", "POST", "/api/voice-review/registry/associations"],
      ["correctLabel", "POST", "/api/voice-review/registry/labels"],
      ["diagnostics", "GET", "/api/voice-review/drafts/:id/diagnostics"],
      ["list", "GET", "/api/voice-review/drafts"],
      ["get", "GET", "/api/voice-review/drafts/:id"],
      ["pause", "POST", "/api/voice-review/drafts/:id/pause"],
      ["play", "POST", "/api/voice-review/drafts/:id/play"],
      ["editBegin", "POST", "/api/voice-review/drafts/:id/edit-begin"],
      ["editSave", "POST", "/api/voice-review/drafts/:id/edit-save"],
      ["editCancel", "POST", "/api/voice-review/drafts/:id/edit-cancel"],
      ["sendNow", "POST", "/api/voice-review/drafts/:id/send-now"],
      ["sendOptions", "GET", "/api/voice-review/drafts/:id/send-options"],
      ["sendReviewed", "POST", "/api/voice-review/drafts/:id/send-reviewed"],
      ["holdSettings", "GET", "/api/voice-review/settings"],
      ["updateHoldSettings", "PUT", "/api/voice-review/settings"],
      ["delete", "POST", "/api/voice-review/drafts/:id/delete"],
      ["snapshot", "GET", "/api/host-status"],
      ["snapshot", "GET", "/api/work-queue/metadata"],
      ["resolve", "POST", "/api/jones/settlement-origins"],
      ["inspect", "POST", "/api/jones/settlement-restores/inspect"],
      ["appearanceRead", "POST", "/api/workstreams/appearance/read"],
      ["appearanceSave", "POST", "/api/workstreams/appearance/write"],
      ["registrationContext", "GET", "/api/workstreams/registration-context"],
      ["operationSubmit", "POST", "/api/workstreams/operations/submit"],
      ["operationRead", "POST", "/api/workstreams/operations/read"],
      ["setupStatus", "GET", "/api/workstreams/setup-status"],
      ["threadPlacements", "POST", "/api/workstreams/thread-placements"],
      ["nativeRead", "POST", "/api/workstreams/native/v1/read"],
      ["nativeExport", "GET", "/api/workstreams/native/v1/export"],
      ["legacyReceiptLookup", "POST", "/api/workstreams/legacy-receipts/v1/lookup"],
      ["list", "GET", "/api/workstreams"],
      ["references", "GET", "/api/workstreams/references"],
      ["reference", "GET", "/api/workstreams/references/:nativeReferenceId"],
      ["detail", "GET", "/api/workstreams/:workstreamId"],
      ["memberships", "GET", "/api/workstreams/:workstreamId/memberships"],
      ["declarations", "GET", "/api/workstreams/:workstreamId/declarations"],
      ["edges", "GET", "/api/workstreams/:workstreamId/edges"],
      ["history", "GET", "/api/workstreams/:workstreamId/history"],
      ["command", "GET", "/api/workstreams/commands/:commandId"],
      ["submit", "POST", "/api/workstreams/commands"],
      ["list", "GET", "/api/jones/personal-workstreams"],
      ["assign", "POST", "/api/jones/personal-workstreams/assign"],
      ["reconcile", "POST", "/api/jones-updates/reconcile"],
      ["recordRetired", "POST", "/api/jones-updates/record-retired"],
      ["prepareNative", "POST", "/api/jones-updates/prepare-native"],
      ["prepareQuit", "POST", "/api/jones-updates/prepare-quit"],
      ["state", "GET", "/api/jones-updates"],
      ["diagnostics", "GET", "/api/jones-updates/diagnostics"],
      ["sourceRelation", "GET", "/api/jones-updates/source-relation"],
      ["check", "POST", "/api/jones-updates/check"],
      ["download", "POST", "/api/jones-updates/download"],
      ["downloadExact", "POST", "/api/jones-updates/download-exact"],
      ["install", "POST", "/api/jones-updates/install"],
      ["operationStart", "POST", "/api/jones-updates/operations/start"],
      ["operationStop", "POST", "/api/jones-updates/operations/stop"],
      ["operationFence", "POST", "/api/jones-updates/operations/fence"],
      ["operationStartBound", "POST", "/api/jones-updates/operations/v2/start"],
      ["operationFenceBound", "POST", "/api/jones-updates/operations/v2/fence"],
      ["operationRead", "POST", "/api/jones-updates/operations/read"],
      ["abandonStage", "POST", "/api/jones-updates/operations/abandon-stage"],
      ["recoverCleanup", "POST", "/api/jones-updates/operations/recover-cleanup"],
      ["recoveryPreflight", "POST", "/api/jones-updates/recovery-preflight"],
      ["query", "POST", "/api/jones/requests/query"],
      ["edit", "POST", "/api/jones/requests/edit"],
      ["reportSuperwhisper", "POST", "/api/jones/error-desk/superwhisper"],
    ]);
    const bearerHeaders = Schema.Struct({
      authorization: Schema.optionalKey(Schema.String),
      dpop: Schema.optionalKey(Schema.String),
    });

    for (const endpoint of routes) {
      expect(endpoint.middlewares.has(EnvironmentAuthenticatedAuth)).toBe(true);
      expect(endpoint.headers?.ast).toEqual(bearerHeaders.ast);
    }
  });
});

it("returns operation refusals as authenticated receipt successes, including read and preflight", () => {
  const endpoints = EnvironmentHttpApi.groups.jonesUpdates.endpoints;
  for (const endpoint of [
    endpoints.operationStart,
    endpoints.operationStop,
    endpoints.operationFence,
    endpoints.operationStartBound,
    endpoints.operationFenceBound,
  ]) {
    expect([...endpoint.success].map((schema) => schema.ast)).toEqual([
      Schema.toCodecJson(JonesOperationReceipt).ast,
    ]);
    expect([...endpoint.error].map((schema) => schema.ast)).toEqual(
      [...endpoints.install.error].map((schema) => schema.ast),
    );
  }
  expect([...endpoints.operationRead.success].map((schema) => schema.ast)).toEqual([
    Schema.toCodecJson(JonesOperationReadResult).ast,
  ]);
  expect([...endpoints.recoveryPreflight.success].map((schema) => schema.ast)).toEqual([
    Schema.toCodecJson(JonesRecoveryPreflight).ast,
  ]);
});

it("preserves V1 request bodies and dispatches bound bodies only through V2 start and fence", () => {
  const endpoints = EnvironmentHttpApi.groups.jonesUpdates.endpoints;
  const uncorrelated = {
    operationId: "11111111-1111-4111-8111-111111111111",
    environmentId: "synthetic-host",
    expectedInstalledSource: "a".repeat(40),
    action: { kind: "download-exact", targetSource: "b".repeat(40) },
  };
  const correlation = {
    planId: "22222222-2222-4222-8222-222222222222",
    deviceKey: "synthetic-host",
  };
  const legacy = { ...uncorrelated, correlation };
  const admission = { kind: "ordinary" };
  const bound = { ...legacy, admission };
  for (const [legacyRoute, legacySchema, boundRoute, boundSchema] of [
    [
      endpoints.operationStart,
      JonesLegacyOperationStartInput,
      endpoints.operationStartBound,
      JonesBoundOperationStartInput,
    ],
    [
      endpoints.operationFence,
      JonesLegacyOperationFenceInput,
      endpoints.operationFenceBound,
      JonesBoundOperationFenceInput,
    ],
  ] as const) {
    const legacyCodec = Schema.toCodecJson(legacySchema);
    const boundCodec = Schema.toCodecJson(boundSchema);
    expect(
      legacyRoute.payload.get("application/json")?.schemas.map((schema) => schema.ast),
    ).toEqual([legacyCodec.ast]);
    expect(boundRoute.payload.get("application/json")?.schemas.map((schema) => schema.ast)).toEqual(
      [boundCodec.ast],
    );
    const decodeLegacy = Schema.decodeUnknownSync(legacyCodec);
    const decodeBound = Schema.decodeUnknownSync(boundCodec);
    expect(decodeLegacy(uncorrelated)).toEqual(uncorrelated);
    expect(decodeLegacy(legacy)).toEqual(legacy);
    expect(() => decodeLegacy(bound)).toThrow();
    expect(decodeBound(bound)).toEqual(bound);
    expect(() => decodeBound(legacy)).toThrow();
    expect(() => decodeBound({ ...uncorrelated, admission })).toThrow();
  }
});

it("requires a nonnegative integer count in quit preparation responses", () => {
  const decode = Schema.decodeUnknownSync(JonesQuitPreparation);
  expect(decode({ prepared: false, threadCount: 0 })).toEqual({ prepared: false, threadCount: 0 });
  expect(decode({ prepared: true, threadCount: 2 })).toEqual({ prepared: true, threadCount: 2 });
  for (const threadCount of [-1, 0.5, Infinity, NaN]) {
    expect(() => decode({ prepared: true, threadCount })).toThrow();
  }
});

it("requires an explicit native attempt without changing ordinary install requests", () => {
  const base = { stagedHandle: "a".repeat(64), environmentId: "fixture", currentVersion: "1.0.0" };
  const decode = Schema.decodeUnknownSync(JonesNativePrepareInput);
  expect(() => decode(base)).toThrow();
  expect(() => decode({ ...base, transactionId: "invalid" })).toThrow();
  expect(decode({ ...base, transactionId: "b".repeat(64) })).toEqual({
    ...base,
    transactionId: "b".repeat(64),
  });
  expect(decodeUpdateInstall(base)).toEqual(base);
});

it("selects an exact source by full commit only and keeps older capability shapes decodable", () => {
  const decode = Schema.decodeUnknownSync(JonesUpdateExactInput);
  const targetSource = "a".repeat(40);
  expect(decode({ targetSource })).toEqual({ targetSource });
  for (const invalid of ["a".repeat(39), "A".repeat(40), "a".repeat(41), "0.1.0-preview.1", ""])
    expect(() => decode({ targetSource: invalid })).toThrow();
  expect(() => decode({})).toThrow();
  const legacy = { check: true, download: true, install: false };
  expect(decodeUpdateCapability(legacy)).toEqual(legacy);
  expect(decodeUpdateCapability({ ...legacy, exactSource: true })).toEqual({
    ...legacy,
    exactSource: true,
  });
});

it("requires the complete immutable binding for an optional staged replacement", () => {
  const decode = Schema.decodeUnknownSync(JonesUpdateExactInput);
  const replace = {
    stagedHandle: "retained-stage",
    sourceSha: "b".repeat(40),
    operationId: "11111111-1111-4111-8111-111111111111",
    environmentId: "synthetic-host",
    currentVersion: "0.1.0-preview.1",
    expectedInstalledSource: "c".repeat(40),
  };
  const input = { targetSource: "a".repeat(40), replace };
  expect(decode(input)).toEqual(input);
  for (const field of Object.keys(replace)) {
    const incomplete: Record<string, unknown> = { ...replace };
    delete incomplete[field];
    expect(() => decode({ ...input, replace: incomplete })).toThrow();
  }
  for (const patch of [
    { sourceSha: "b".repeat(39) },
    { expectedInstalledSource: "C".repeat(40) },
    { operationId: "11111111-1111-5111-8111-111111111111" },
    { stagedHandle: "" },
    { environmentId: "" },
    { currentVersion: "" },
  ])
    expect(() => decode({ ...input, replace: { ...replace, ...patch } })).toThrow();
  const capability = {
    check: true,
    download: true,
    install: false,
    exactSource: true,
    replaceStaged: true,
  };
  expect(decodeUpdateCapability(capability)).toEqual(capability);
});

it("retains only authenticated unavailable legacy Workstreams endpoints", () => {
  expect(Object.hasOwn(EnvironmentHttpApi.groups, "workstreamsNative")).toBe(false);
  for (const endpoint of Object.values(EnvironmentHttpApi.groups.workstreams.endpoints)) {
    expect(endpoint.middlewares.has(EnvironmentAuthenticatedAuth)).toBe(true);
    expect(
      [...endpoint.error].some(
        (s) =>
          SchemaAST.resolveAt<number>("httpApiStatus")(s.ast) === 409 &&
          Schema.is(s)(new EnvironmentHttpConflictError({ message: "workstreams_not_configured" })),
      ),
    ).toBe(true);
    for (const success of endpoint.success) expect(Schema.is(success)({})).toBe(false);
  }
  const decode = Schema.decodeUnknownSync(EnvironmentHttpConflictError);
  expect(
    decode({ _tag: "EnvironmentHttpConflictError", message: "workstreams_not_configured" }).message,
  ).toBe("workstreams_not_configured");
});

// Frozen wire decoder from 25b131a0af87b4ef868b6336fcf759a4c5a2acd8.
// Supplemental fields must remain acceptable to clients built before settlement support.
const BaseJonesUpdatePhase = Schema.Literals([
  "checking",
  "building",
  "no-new",
  "available",
  "downloading",
  "verifying",
  "staged",
  "preparing",
  "installing",
  "committed",
  "rolled-back",
  "blocked",
  "error",
]);

const BaseJonesUpdateProvenance = Schema.Struct({
  repository: Schema.Literal("Jones-Systems/Jones-Code"),
  sourceSha: TrimmedNonEmptyString,
  sourceTree: TrimmedNonEmptyString,
  workflow: TrimmedNonEmptyString,
  runId: Schema.Number,
  runAttempt: Schema.Number,
  artifactId: Schema.Number,
  artifactDigest: TrimmedNonEmptyString,
  platform: Schema.Literals(["linux", "darwin"]),
  architecture: Schema.Literals(["x64", "arm64"]),
  version: Schema.optionalKey(TrimmedNonEmptyString),
  buildStartedAt: Schema.optionalKey(JonesBuildStartedAt),
  payloadSha256: Schema.optionalKey(TrimmedNonEmptyString),
});

const BaseJonesUpdateCapability = Schema.Struct({
  check: Schema.Boolean,
  download: Schema.Boolean,
  install: Schema.Boolean,
  /**
   * The server accepts the exact-source download action. Absent means unsupported, which is how
   * older servers read; it is never advertised without `download`.
   */
  exactSource: Schema.optionalKey(Schema.Boolean),
  reason: Schema.optionalKey(
    Schema.Literals([
      "bootstrap-required",
      "source-unqualified",
      "unsupported-platform",
      "native-consent-required",
      "blocked",
    ]),
  ),
});

/**
 * Present only on a host enrolled to follow a laptop. Such a host offers, stages and installs
 * exactly `leaderSource`, the laptop's committed source, and only a build whose commit has
 * `leaderTree`; null means the laptop has not published one yet, so the host holds. Hosts without
 * a policy select their own builds.
 */
const BaseJonesUpdatePolicy = Schema.Struct({
  role: Schema.Literal("follower"),
  leaderSource: Schema.NullOr(Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/))),
  /** Sent with every published `leaderSource`. */
  leaderTree: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/))),
});

/** The staged handle is immutable even when a later check discovers another build. */
const BaseJonesUpdateState = Schema.Struct({
  source: Schema.Literal("jones-actions"),
  channel: Schema.Literal("jones-main"),
  phase: BaseJonesUpdatePhase,
  revision: Schema.optionalKey(Schema.Number),
  capability: BaseJonesUpdateCapability,
  provenance: Schema.optionalKey(BaseJonesUpdateProvenance),
  stagedHandle: Schema.optionalKey(TrimmedNonEmptyString),
  message: Schema.optionalKey(Schema.String),
  checkedAt: Schema.optionalKey(Schema.String),
  environmentId: Schema.optionalKey(EnvironmentId),
  currentVersion: Schema.optionalKey(Schema.String),
  currentBuildStartedAt: Schema.optionalKey(JonesBuildStartedAt),
  installedSource: Schema.optionalKey(
    Schema.Struct({
      repository: Schema.Literal("Jones-Systems/Jones-Code"),
      sha: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/)),
      tree: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/)),
    }),
  ),
  updateId: Schema.optionalKey(TrimmedNonEmptyString),
  outcome: Schema.optionalKey(
    Schema.Struct({
      status: Schema.Literals(["committed", "rolled-back", "blocked"]),
      reason: Schema.optionalKey(Schema.String),
      fromVersion: TrimmedNonEmptyString,
      targetVersion: TrimmedNonEmptyString,
    }),
  ),
  recovery: Schema.optionalKey(
    Schema.Struct({
      method: Schema.Literals(["clone", "copy"]),
      bytes: Schema.Number,
      completedAt: Schema.String,
      durationMs: Schema.optionalKey(Schema.Number),
    }),
  ),
  migrationPlan: Schema.optionalKey(
    Schema.Struct({
      pendingUpstream: Schema.Array(Schema.Number),
      pendingJones: Schema.Array(Schema.Number),
    }),
  ),
  policy: Schema.optionalKey(BaseJonesUpdatePolicy),
});

const decodeBaseJonesUpdateState = Schema.decodeUnknownSync(BaseJonesUpdateState);
const decodeJonesUpdateState = Schema.decodeUnknownSync(JonesUpdateState);
const decodeJonesUpdateReconcileInput = Schema.decodeUnknownSync(JonesUpdateReconcileInput);
const decodeJonesUpdateRecordRetiredInput = Schema.decodeUnknownSync(JonesUpdateRecordRetiredInput);

it("keeps install-plan details additive for legacy update decoders and missing capabilities", () => {
  const operationId = "11111111-1111-4111-8111-111111111111";
  const source = "a".repeat(40);
  const tree = "b".repeat(40);
  const checkedAt = "2026-10-27T04:00:00Z";
  const base = {
    source: "jones-actions",
    channel: "jones-main",
    phase: "available",
    capability: { check: true, download: true, install: true },
    policy: { role: "follower", leaderSource: null },
    recovery: { method: "clone", bytes: 1024, completedAt: checkedAt },
  };
  const additive = {
    ...base,
    capability: {
      ...base.capability,
      operations: 1,
      boundAdmission: 1,
      recoveryPolicy: 1,
      downloadProgress: 1,
    },
    statusRevision: 2,
    downloadProgress: { receivedBytes: 64, bytesPerSecond: 32, stalled: false },
    policy: { ...base.policy, reviewTarget: { source, tree, directiveId: operationId } },
    recovery: { ...base.recovery, requested: "clone-required" },
    operation: {
      protocol: 1,
      operationId,
      environmentId: "synthetic-host",
      action: { kind: "download-exact", targetSource: source },
      expectedInstalledSource: tree,
      phase: "held",
      updatedAt: checkedAt,
      code: "future-held-reason",
    },
    checkClassification: {
      kind: "incomplete-discovery",
      checkedAt,
      discovery: {
        termination: "window-ended",
        bounded: true,
        unresolvedLimits: ["ci-page"],
      },
      pendingCount: 2,
      failedQualificationCount: 1,
      cancelledQualificationCount: 3,
    },
  };
  expect(decodeBaseJonesUpdateState(additive)).toEqual(base);
  expect(decodeJonesUpdateState(base)).toEqual(base);
  expect(decodeJonesUpdateState(additive)).toEqual(additive);
  expect(decodeJonesUpdateState(base).capability.operations).toBeUndefined();
  expect(decodeJonesUpdateState(base).capability.boundAdmission).toBeUndefined();
  expect(decodeJonesUpdateState(base).capability.recoveryPolicy).toBeUndefined();
  expect(decodeJonesUpdateState(base).capability.downloadProgress).toBeUndefined();
  for (const phase of [
    "checking",
    "building",
    "no-new",
    "available",
    "downloading",
    "verifying",
    "staged",
    "preparing",
    "installing",
    "committed",
    "rolled-back",
    "blocked",
    "error",
  ]) {
    expect(decodeJonesUpdateState({ ...additive, phase }).phase).toBe(phase);
    expect(decodeBaseJonesUpdateState({ ...additive, phase })).toEqual({ ...base, phase });
  }
  for (const phase of ["stop-requested", "stopped", "held", "fenced"])
    expect(() => decodeJonesUpdateState({ ...base, phase })).toThrow();
  for (const capability of [
    { ...base.capability, operations: true },
    { ...base.capability, operations: 2 },
    { ...additive.capability, boundAdmission: true },
    { ...additive.capability, boundAdmission: 2 },
    { ...base.capability, recoveryPolicy: 2 },
  ])
    expect(() => decodeJonesUpdateState({ ...base, capability })).toThrow();
});

it("keeps bounded discovery classification distinct from the existing update phase", () => {
  const state = {
    source: "jones-actions",
    channel: "jones-main",
    phase: "no-new",
    capability: { check: true, download: false, install: false },
  };
  const classification = {
    kind: "no-eligible-package-in-window",
    checkedAt: "2026-10-27T04:00:00Z",
    discovery: {
      termination: "window-ended",
      bounded: true,
      unresolvedLimits: ["producer-pages", "ci-page", "artifact-page", "unknown-terminal-evidence"],
    },
  };
  expect(
    decodeJonesUpdateState({ ...state, checkClassification: classification }).checkClassification,
  ).toEqual(classification);
  for (const kind of [
    "available",
    "target-already-running",
    "qualification-pending",
    "qualification-failed",
    "no-eligible-package-in-window",
    "incomplete-discovery",
    "failure",
  ])
    expect(
      decodeJonesUpdateState({ ...state, checkClassification: { ...classification, kind } })
        .checkClassification?.kind,
    ).toBe(kind);
  expect(() =>
    decodeJonesUpdateState({
      ...state,
      checkClassification: {
        ...classification,
        discovery: {
          ...classification.discovery,
          unresolvedLimits: [...classification.discovery.unresolvedLimits, "ci-page"],
        },
      },
    }),
  ).toThrow();
  expect(() =>
    decodeJonesUpdateState({
      ...state,
      checkClassification: { ...classification, kind: "exhaustive" },
    }),
  ).toThrow();
});

it("preserves old and new decoder compatibility without changing failed outcomes", () => {
  const oldState = {
    source: "jones-actions",
    channel: "jones-main",
    phase: "error",
    capability: { check: true, download: true, install: false },
    updateId: "11111111-1111-4111-8111-111111111111",
    outcome: {
      status: "blocked",
      fromVersion: "0.1.0",
      targetVersion: "0.2.0",
      reason: "launcher-restarted",
    },
  };
  const supplemental = {
    settlement: "legacy-reconciled",
    settlementRefusal: "restore-pending",
    cause: "backup refused",
    launcherVersion: "0.1.0",
    childVersion: "0.2.0",
    launcherSettlement: "unsupported",
    launcherRefresh: "recommended",
    launcherRefreshReason: "settlement-unsupported",
  };
  expect(decodeBaseJonesUpdateState({ ...oldState, ...supplemental })).toEqual(oldState);
  expect(decodeJonesUpdateState(oldState)).toEqual(oldState);
  expect(decodeJonesUpdateState({ ...oldState, ...supplemental })).toEqual({
    ...oldState,
    ...supplemental,
  });
  for (const refusal of [
    "not-failed",
    "not-found",
    "insufficient-evidence",
    "restore-pending",
    "active-changed",
    "trial-evidence-present",
    "retired-evidence-mismatch",
    "settlement-write-failed",
    "capability-unsupported",
  ]) {
    expect(
      decodeJonesUpdateState({ ...oldState, settlementRefusal: refusal }).settlementRefusal,
    ).toBe(refusal);
  }
});

it("requires both reconciliation identities and bounds retired evidence location", () => {
  const input = {
    operationId: "11111111-1111-4111-8111-111111111111",
    requestId: "22222222-2222-4222-8222-222222222222",
  };
  expect(decodeJonesUpdateReconcileInput(input)).toEqual(input);
  expect(() => decodeJonesUpdateReconcileInput({ operationId: input.operationId })).toThrow();
  expect(() => decodeJonesUpdateRecordRetiredInput(input)).toThrow();
  expect(
    decodeJonesUpdateRecordRetiredInput({
      ...input,
      retiredLocation: "synthetic-retired",
    }),
  ).toEqual({ ...input, retiredLocation: "synthetic-retired" });
});
