import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId } from "../baseSchemas.ts";
import type { DesktopBridge } from "../ipc.ts";
import {
  confirmsInstallPlanCancellation,
  JonesInstallPlan,
  JonesInstallPlanCliRequest,
  JonesInstallPlanDevice,
  JonesInstallPlanGrant,
  JonesInstallPlanHostOperation,
  JonesInstallPlanLaptop,
  JonesInstallPlanRequest,
  JonesInstallPlanResult,
  JonesInstallPlanState,
} from "./installPlan.ts";

const planId = "11111111-1111-4111-8111-111111111111";
const operationId = "22222222-2222-4222-8222-222222222222";
const stopId = "33333333-3333-4333-8333-333333333333";
const enrollmentId = "44444444-4444-4444-8444-444444444444";
const source = "a".repeat(40);
const tree = "b".repeat(40);
const installed = "c".repeat(40);
const at = "2026-10-27T04:00:00Z";
const environmentId = "synthetic-remote";
const target = {
  repository: "Jones-Systems/Jones-Code",
  sourceSha: source,
  sourceTree: tree,
  version: "2.0.0",
} as const;
const select = {
  environmentId,
  label: "Synthetic remote",
  route: "follower-operations",
  enrollmentId,
} as const;
const review = {
  reviewedAt: at,
  stagedHandle: "host-stage",
  targetSource: source,
  currentVersion: "1.0.0",
  expectedInstalledSource: installed,
  continueRunningThreads: false,
  recovery: { policy: "clone-required", preflightId: stopId },
} as const;
const operationStart = {
  kind: "operation-start",
  input: {
    operationId,
    environmentId,
    expectedInstalledSource: installed,
    action: { kind: "download-exact", targetSource: source },
    correlation: { planId, deviceKey: environmentId },
  },
} as const;
const directiveInput = {
  directiveId: operationId,
  enrollmentId,
  environmentId,
  repository: "Jones-Systems/Jones-Code",
  targetSource: source,
  targetTree: tree,
  expectedDirectiveId: null,
} as const;
const directive = {
  directiveId: operationId,
  targetSource: source,
  targetTree: tree,
  mode: "manual-review",
  issuedAt: at,
} as const;
const lease = { claimant: "synthetic-window", reservedAt: at, leaseUntil: "2026-10-27T04:01:00Z" };
const operation = { operationId, step: "download", request: operationStart, lease } as const;
const device = { ...select, membership: "selected", addedAt: at, operations: [operation] } as const;
const laptop = { environmentId: "synthetic-laptop", operations: [] } as const;
const plan = {
  schema: 1,
  planId,
  revision: 1,
  createdAt: at,
  origin: "update-button",
  target,
  from: { version: "1.0.0", sourceSha: installed },
  laptop,
  devices: [device],
} as const;
const state = {
  schema: 1,
  current: plan,
  last: null,
  laptop: { observedAt: at, activationBlocked: false },
  view: { complete: false },
} as const;
const receipt = {
  ...operationStart.input,
  protocol: 1,
  phase: "running",
  acceptedAt: at,
  updatedAt: at,
  jobId: stopId,
} as const;

const compiledIs1 = Schema.is(JonesInstallPlanState);

describe("install-plan renderer authority", () => {
  const decode = Schema.decodeUnknownSync(JonesInstallPlanRequest);
  it("keeps old plan reads decodable and adds only optional client correlation", () => {
    expect(decode({ type: "read" })).toEqual({ type: "read" });
    expect(decode({ type: "read", commandId: operationId })).toEqual({
      type: "read",
      commandId: operationId,
    });
    const command = {
      commandId: stopId,
      environmentId,
      targetSource: source,
      action: "install",
      stagedHandle: review.stagedHandle,
      planId,
      expectedRevision: 1,
    };
    expect(decode({ type: "laptop", planId, action: "install", review, command })).toMatchObject({
      command,
      review,
    });
    const { expectedInstalledSource: _installed, ...legacy } = review;
    expect(() =>
      decode({
        type: "laptop",
        planId,
        action: "install",
        review: { ...legacy, kind: "legacy-staged" },
        command,
      }),
    ).toThrow();
    expect(compiledIs1(state)).toBe(true);
    expect(compiledIs1({ ...state, clientCommands: 1 })).toBe(true);
  });

  it("preserves an optional exact Laptop download identity on Stop", () => {
    const legacy = { type: "laptop", planId, action: "stop" } as const;
    const bound = { ...legacy, operationId };
    expect(decode(legacy)).toEqual(legacy);
    expect(decode(bound)).toEqual(bound);
    expect(() => decode({ ...bound, operationId: "unqualified-operation" })).toThrow();
  });

  it("keeps recovery evidence and the old gate closure in a plan response", () => {
    const decodeState = Schema.decodeUnknownSync(JonesInstallPlanState);
    const paused = {
      ...state,
      current: {
        ...plan,
        laptop: {
          ...laptop,
          gate: {
            openedAt: at,
            basis: "prior-verified",
            transactionId: "verified-transaction",
            activeGeneration: "verified-generation",
            activeSource: source,
            activeTree: tree,
          },
          gateClosed: { at, reason: "blocked" },
          gatePause: true,
        },
      },
      laptop: {
        ...state.laptop,
        activationBlocked: true,
        reopenToCheckInstall: true,
      },
    };
    expect(decodeState(paused)).toEqual(paused);
    const inspected = { ...state, laptop: { ...state.laptop, startupInspectionComplete: true } };
    expect(decodeState(inspected)).toEqual(inspected);
    expect(decodeState(state)).toEqual(state);
  });

  it("accepts the bounded request vocabulary and retains CAS and review bindings", () => {
    const requests = [
      { type: "read" },
      { type: "publication" },
      { type: "publication", acceptOrdinaryRecovery: 1 },
      {
        type: "start",
        origin: "update-everything",
        target,
        select: [select],
        laptop: { action: "install", review },
      },
      { type: "edit", planId, expectedRevision: 1, select: [], deselect: [environmentId] },
      { type: "laptop", planId, action: "preflight", review },
      {
        type: "claim",
        planId,
        environmentId,
        claimant: "synthetic-window",
        step: "install",
        explicit: true,
        action: {
          kind: "install",
          stagedHandle: review.stagedHandle,
          currentVersion: review.currentVersion,
          targetSource: source,
          recovery: review.recovery,
        },
        expectedInstalledSource: installed,
        review,
      },
      {
        type: "claim",
        planId,
        environmentId,
        claimant: "synthetic-window",
        step: "directive",
        explicit: false,
        enrollmentId,
        expectedDirectiveId: null,
      },
      {
        type: "report",
        planId,
        environmentId,
        operationId,
        evidence: { kind: "receipt", receipt },
      },
      { type: "end", planId, environmentId, expectedRevision: 2 },
      { type: "dismiss", planId, expectedRevision: 3 },
    ];
    for (const request of requests) expect(decode(request)).toEqual(request);
    expect(() => decode({ type: "dismiss", planId })).toThrow();
    expect(() => decode({ type: "end", planId, expectedRevision: 1 })).toThrow();
    expect(() =>
      decode({ type: "claim", planId, environmentId, claimant: "window", step: "install" }),
    ).toThrow();
    expect(() =>
      decode({
        type: "start",
        origin: "update-button",
        target: { ...target, repository: "another/repository" },
        select: [],
      }),
    ).toThrow();
  });

  it("carries the bound admission capability between schema-1 views and claims", () => {
    const decodeState = Schema.decodeUnknownSync(JonesInstallPlanState);
    const claim = {
      type: "claim",
      planId,
      environmentId,
      claimant: lease.claimant,
      step: "download",
      explicit: true,
      action: operationStart.input.action,
      expectedInstalledSource: installed,
    };
    const advertised = { ...state, view: { ...state.view, boundAdmission: 1 } };
    const negotiated = { ...claim, boundAdmission: 1 };
    expect(decodeState(state)).toEqual(state);
    expect(decodeState(advertised)).toEqual(advertised);
    expect(decode(claim)).toEqual(claim);
    expect(decode(negotiated)).toEqual(negotiated);
    for (const boundAdmission of [2, true]) {
      expect(() => decodeState({ ...state, view: { ...state.view, boundAdmission } })).toThrow();
      expect(() => decode({ ...claim, boundAdmission })).toThrow();
    }
  });

  it("rejects renderer verification, arbitrary recording and native laptop evidence reports", () => {
    for (const type of ["verify", "record", "bindLaptopInstall", "recordLaptopOutcome"])
      expect(() => decode({ type, planId, evidence: { activeSource: source } })).toThrow();
    for (const evidence of [
      { kind: "laptop", activeSource: source, committedTransactionId: "fabricated" },
      { kind: "receipt", receipt: { operationId, phase: "completed" } },
      { kind: "outcome", status: "committed" },
    ])
      expect(() =>
        decode({ type: "report", planId, environmentId, operationId, evidence }),
      ).toThrow();
    expect(() => decode({ type: "laptop", planId, action: "verify" })).toThrow();
  });

  it("drops unrecognized native evidence fields from otherwise valid renderer requests", () => {
    const native = {
      binding: { transactionId: "fabricated" },
      gate: { activeSource: source },
      gateClosed: { reason: "changed" },
      activationBlocked: false,
      gatePause: true,
      startupInspectionComplete: true,
      reopenToCheckInstall: true,
    };
    expect(decode({ type: "read", ...native })).toEqual({ type: "read" });
    expect(
      decode({
        type: "start",
        origin: "update-button",
        target,
        select: [],
        laptop: { action: "download", ...native },
        ...native,
      }),
    ).toEqual({
      type: "start",
      origin: "update-button",
      target,
      select: [],
      laptop: { action: "download" },
    });
    expect(decode({ type: "laptop", planId, action: "install", review, ...native })).toEqual({
      type: "laptop",
      planId,
      action: "install",
      review,
    });
  });

  it("accepts only the target receipt or fleet directive report envelopes", () => {
    const status = {
      operationProtocol: 1,
      planDirectiveProtocol: 1,
      environmentId,
      enrollment: null,
      operation: null,
      update: null,
      follower: {
        protocol: 1,
        leaderSource: null,
        state: "waiting-for-leader",
        planDirective: directive,
      },
    };
    for (const evidence of [
      { kind: "directive", status },
      { kind: "directive-refused", reason: "conflict", message: "Enrollment changed" },
      {
        kind: "directive-fence",
        expectedRevision: 9,
        proof: { protocol: 1, input: directiveInput, outcome: "fenced" },
      },
    ]) {
      const request = { type: "report", planId, environmentId, operationId, evidence };
      expect(decode(request)).toEqual(request);
    }
    expect(() =>
      decode({
        type: "report",
        planId,
        environmentId,
        operationId,
        evidence: { kind: "directive-refused", reason: "unknown-reason", message: "x" },
      }),
    ).toThrow();
    expect(() =>
      decode({
        type: "report",
        planId,
        environmentId,
        operationId,
        evidence: {
          kind: "directive-fence",
          proof: { protocol: 1, input: directiveInput, outcome: "fenced" },
        },
      }),
    ).toThrow();
  });

  it("marks a positive ledger read of a legacy refusal without changing the receipt", () => {
    const legacyRefusal = {
      ...operationStart.input,
      protocol: 1,
      phase: "refused",
      updatedAt: at,
      code: "unsupported",
    };
    const evidence = { kind: "receipt", receipt: legacyRefusal };
    const report = { type: "report", planId, environmentId, operationId, evidence };
    const ledgerReport = { ...report, evidence: { ...evidence, ledgerRead: true } };
    expect(decode(report)).toEqual(report);
    expect(decode(ledgerReport)).toEqual(ledgerReport);
    expect(() => decode({ ...report, evidence: { ...evidence, ledgerRead: false } })).toThrow();
    expect(() =>
      decode({ ...report, evidence: { kind: "receipt", receipt: null, ledgerRead: true } }),
    ).toThrow();
    const directiveRefusal = { kind: "directive-refused", reason: "conflict", message: "Changed" };
    expect(decode({ ...report, evidence: { ...directiveRefusal, ledgerRead: true } })).toEqual({
      ...report,
      evidence: directiveRefusal,
    });
  });

  it("bounds edit/start selections, deselections and renderer claimant labels", () => {
    const selections = Array.from({ length: 16 }, () => select);
    expect(decode({ type: "start", origin: "settings", target, select: selections })).toMatchObject(
      { select: selections },
    );
    expect(() =>
      decode({ type: "start", origin: "settings", target, select: [...selections, select] }),
    ).toThrow();
    expect(() =>
      decode({
        type: "edit",
        planId,
        expectedRevision: 1,
        select: [...selections, select],
        deselect: [],
      }),
    ).toThrow();
    expect(() =>
      decode({
        type: "edit",
        planId,
        expectedRevision: 1,
        select: [],
        deselect: Array.from({ length: 17 }, () => environmentId),
      }),
    ).toThrow();
    expect(() =>
      decode({
        type: "start",
        origin: "settings",
        target,
        select: [{ ...select, label: "x".repeat(65) }],
      }),
    ).toThrow();
    expect(() =>
      decode({
        type: "claim",
        planId,
        environmentId,
        claimant: "x".repeat(65),
        step: "download",
        explicit: true,
      }),
    ).toThrow();
  });
});

const compiledDecodeUnknownSync2 = Schema.decodeUnknownSync(JonesInstallPlanLaptop);
const compiledDecodeUnknownSync3 = Schema.decodeUnknownSync(JonesInstallPlanState);
const compiledDecodeUnknownSync4 = Schema.decodeUnknownSync(JonesInstallPlanResult);
const compiledDecodeSync5 = Schema.decodeSync(JonesInstallPlanHostOperation);
const compiledDecodeUnknownSync6 = Schema.decodeUnknownSync(JonesInstallPlanHostOperation);
const compiledDecodeSync7 = Schema.decodeSync(JonesInstallPlan);
const compiledDecodeSync8 = Schema.decodeSync(JonesInstallPlanDevice);
const compiledDecodeUnknownSync9 = Schema.decodeUnknownSync(JonesInstallPlan);
const compiledDecodeSync10 = Schema.decodeSync(JonesInstallPlanResult);

const decodeIncomingRecovery3 = Schema.decodeSync(JonesInstallPlanRequest);

const decodeIncomingRecovery2 = Schema.decodeSync(JonesInstallPlanState);

describe("install-plan persisted and native output contracts", () => {
  it("keeps native transaction/generation/source evidence on output, distinct from requests", () => {
    const bound = {
      ...laptop,
      binding: {
        operationId,
        stagedHandle: "laptop-stage",
        targetSource: source,
        targetTree: tree,
        transactionId: "native-transaction",
        fromGeneration: "old-generation",
        boundAt: at,
      },
      gate: {
        openedAt: at,
        basis: "plan-install",
        transactionId: "native-transaction",
        activeGeneration: "new-generation",
        activeSource: source,
        activeTree: tree,
      },
    };
    expect(compiledDecodeUnknownSync2(bound)).toEqual(bound);
    const observed = {
      ...state,
      current: { ...plan, laptop: bound },
      laptop: {
        observedAt: at,
        environmentId: laptop.environmentId,
        activeVersion: "2.0.0",
        activeGeneration: "new-generation",
        activeSource: source,
        activeTree: tree,
        committedTransactionId: "native-transaction",
        activationBlocked: false,
      },
    };
    expect(compiledDecodeUnknownSync3(observed)).toEqual(observed);
    const codec = Schema.toCodecJson(JonesInstallPlanState);
    const decodeJsonState = Schema.decodeSync(codec);
    expect(decodeJsonState(Schema.encodeUnknownSync(codec)(observed))).toEqual(observed);
    expect(() =>
      compiledDecodeUnknownSync2({
        ...bound,
        gate: { openedAt: at, basis: "plan-install", activeSource: source, activeTree: tree },
      }),
    ).toThrow();
    const closed = { ...bound, gateClosed: { at, reason: "rolled-back" } };
    expect(compiledDecodeUnknownSync2(closed)).toEqual(closed);
  });

  it("roundtrips ordinary recovery separately from warm commits and accepts opt-in publication", () => {
    const ordinaryRecovery = {
      transactionId: `manual-${"d".repeat(64)}`,
      activeGeneration: "d".repeat(64),
      manifestSha256: "e".repeat(64),
      receiptSha256: "f".repeat(64),
    };
    const observed = { ...state, laptop: { ...state.laptop, ordinaryRecovery } };
    expect(decodeIncomingRecovery2(observed)).toEqual(observed);
    const unproved = {
      ...state,
      laptop: { ...state.laptop, ordinaryRecoveryUnproved: "readiness-unavailable" },
    };
    expect(decodeIncomingRecovery2(unproved)).toEqual(unproved);
    for (const ordinaryRecoveryUnproved of ["", "Readiness", "x".repeat(65), "bad code"])
      expect(compiledIs1({ ...state, laptop: { ...state.laptop, ordinaryRecoveryUnproved } })).toBe(
        false,
      );
    expect(
      compiledIs1({
        ...observed,
        laptop: {
          ...observed.laptop,
          ordinaryRecovery: { ...ordinaryRecovery, transactionId: "warm" },
        },
      }),
    ).toBe(false);
    expect(
      decodeIncomingRecovery3({
        type: "publication",
        acceptOrdinaryRecovery: 1,
      }),
    ).toEqual({ type: "publication", acceptOrdinaryRecovery: 1 });
    const publication = {
      kind: "ordinary-verified",
      source: {
        repository: target.repository,
        sha: source,
        tree,
      },
    };
    expect(compiledDecodeUnknownSync4({ state: observed, publication })).toEqual({
      state: observed,
      publication,
    });
  });

  it("retains host operation leases, Stop/fence correlation, and directive observations", () => {
    const held = { ...operation, stop: { stopId, lease }, fence: { lease }, receipt };
    expect(compiledDecodeSync5(held)).toEqual(held);
    const applied = {
      ...operation,
      step: "directive",
      request: { kind: "plan-directive", input: directiveInput },
      directive: { kind: "applied", observedAt: at, directive },
    };
    expect(compiledDecodeUnknownSync6(applied)).toEqual(applied);
    expect(() =>
      compiledDecodeUnknownSync6({
        ...operation,
        request: { kind: "operation-stop", input: { operationId, stopId, environmentId } },
      }),
    ).toThrow();
  });

  it("round-trips legacy and bound dispatch envelopes with their original request bodies", () => {
    const decode = Schema.decodeUnknownSync(JonesInstallPlanGrant);
    const grant = { planId, environmentId, operationId, leaseUntil: lease.leaseUntil };
    const admission = {
      kind: "follower",
      enrollmentId,
      directiveId: stopId,
      targetSource: source,
      targetTree: tree,
    };
    const input = { ...operationStart.input, admission };
    const boundStart = { kind: "operation-start", input };
    const recorded = { ...operation, request: boundStart, receipt: { ...receipt, admission } };
    expect(compiledDecodeUnknownSync6(recorded)).toEqual(recorded);
    for (const [step, request] of [
      ["download", operationStart],
      ["stop", { kind: "operation-stop", input: { operationId, stopId, environmentId } }],
      ["fence", { kind: "operation-fence", input: operationStart.input }],
      ["directive", { kind: "plan-directive", input: directiveInput }],
      ["download", boundStart],
      ["fence", { kind: "operation-fence", input }],
    ] as const)
      expect(decode({ ...grant, step, request })).toEqual({ ...grant, step, request });
    expect(() =>
      decode({
        ...grant,
        step: "stop",
        request: { kind: "operation-stop", input: { operationId, environmentId } },
      }),
    ).toThrow();
  });

  it("bounds persisted devices and host/Laptop operations without discarding unresolved work", () => {
    expect(compiledDecodeSync7(plan)).toEqual(plan);
    expect(
      compiledDecodeSync7({
        ...plan,
        devices: Array.from({ length: 16 }, () => device),
      }).devices,
    ).toHaveLength(16);
    expect(() =>
      compiledDecodeSync7({
        ...plan,
        devices: Array.from({ length: 17 }, () => device),
      }),
    ).toThrow();
    expect(
      compiledDecodeSync8({
        ...device,
        operations: Array.from({ length: 16 }, () => operation),
      }).operations,
    ).toHaveLength(16);
    expect(() =>
      compiledDecodeSync8({
        ...device,
        operations: Array.from({ length: 17 }, () => operation),
      }),
    ).toThrow();
    const laptopOperation = {
      operationId,
      step: "download",
      requestedAt: at,
      worker: { pid: 123, processGroup: 123 },
      result: { status: "held", at, code: "exit-unproved" },
    };
    expect(
      compiledDecodeUnknownSync2({
        ...laptop,
        operations: Array.from({ length: 16 }, () => laptopOperation),
      }).operations,
    ).toHaveLength(16);
    expect(() =>
      compiledDecodeUnknownSync2({
        ...laptop,
        operations: Array.from({ length: 17 }, () => laptopOperation),
      }),
    ).toThrow();
    expect(() => compiledDecodeUnknownSync9({ ...plan, schema: 2 })).toThrow();
  });

  it("carries read-only refusals, publication withholding and bounded edit outcomes", () => {
    const result = {
      state: { ...state, readOnly: { code: "newer-schema", message: "Retained read-only" } },
      publication: { kind: "withheld", code: "plan-managed", message: "Plan owns this target" },
      refused: { code: "gate-closed", message: "Laptop not committed" },
      applied: [{ environmentId, result: "locked-started", reason: "Already dispatched" }],
    };
    expect(compiledDecodeUnknownSync4(result)).toEqual(result);
    const outcome = { environmentId, result: "unchanged" };
    expect(() =>
      compiledDecodeUnknownSync4({
        state,
        applied: Array.from({ length: 17 }, () => outcome),
      }),
    ).toThrow();
    expect(() =>
      compiledDecodeSync10({
        state,
        refused: { code: "gate-closed", message: "x".repeat(513) },
      }),
    ).toThrow();
  });

  it("allows older desktop bridges to omit both plan hooks", () => {
    const legacy: Pick<DesktopBridge, "installPlan" | "onInstallPlan"> = {};
    expect(legacy.installPlan).toBeUndefined();
    expect(legacy.onInstallPlan).toBeUndefined();
  });
});

it("decodes an independent exact-bound native preflight without granting any plan or policy authority", () => {
  const decode = Schema.decodeUnknownSync(JonesInstallPlanRequest);
  const input = {
    environmentId: "synthetic-laptop",
    stagedHandle: "stage",
    currentVersion: "old",
    expectedInstalledSource: installed,
  };
  expect(decode({ type: "recovery-preflight", input })).toEqual({
    type: "recovery-preflight",
    input,
  });
  for (const key of Object.keys(input)) {
    const partial = Object.fromEntries(Object.entries(input).filter(([name]) => name !== key));
    expect(() => decode({ type: "recovery-preflight", input: partial })).toThrow();
  }
  expect(
    decode({
      type: "recovery-preflight",
      input,
      planId,
      preflightId: operationId,
      policy: "clone-required",
      activeGeneration: "fabricated",
    }),
  ).toEqual({ type: "recovery-preflight", input });
});

it("negotiates recovery history and exact displayed revisions on wire version one", () => {
  const decodeRequest = Schema.decodeUnknownSync(JonesInstallPlanRequest);
  const decodeResult = Schema.decodeUnknownSync(JonesInstallPlanResult);
  const decodeCli = Schema.decodeUnknownSync(JonesInstallPlanCliRequest);
  expect(decodeRequest({ type: "read-history", planId })).toEqual({ type: "read-history", planId });
  const stop = { type: "laptop", action: "stop", planId, operationId } as const;
  expect(decodeRequest(stop)).toEqual(stop);
  expect(decodeRequest({ ...stop, expectedRevision: 2 })).toEqual({ ...stop, expectedRevision: 2 });
  expect(() => decodeRequest({ ...stop, expectedRevision: 2.5 })).toThrow();
  const closed = {
    ...plan,
    dismissedAt: at,
    cancelled: true,
    cancelledFromRevision: 1,
    revision: 2,
  } as const;
  const result = {
    state: {
      ...state,
      current: null,
      last: closed,
      documentRevision: 3,
      view: { complete: false, recoveryHistory: 1 },
      recoveryHistory: [
        {
          planId,
          revision: 2,
          targetVersion: target.version,
          closedAt: at,
          pendingLaptop: false,
          pendingDevices: [{ environmentId, label: "Synthetic remote" }],
        },
      ],
    },
    historyPlan: closed,
  };
  expect(decodeResult(result)).toEqual(result);
  const request = {
    version: 1,
    requestId: stopId,
    type: "jones-install-plan",
    action: { type: "read", planId },
  } as const;
  expect(decodeCli(request)).toEqual(request);
});

it("confirms a cancellation only for the recorded revision", () => {
  const action = {
    type: "cancel-plan",
    planId,
    environmentId: EnvironmentId.make(laptop.environmentId),
    expectedRevision: 1,
    confirmed: true,
  } as const;
  const closed = { ...plan, cancelled: true, dismissedAt: at, revision: 8 } as const;
  const decodeResult = Schema.decodeUnknownSync(JonesInstallPlanResult);
  const response = (last: unknown) =>
    decodeResult({
      state: {
        ...state,
        current: null,
        last,
        laptop: { ...state.laptop, environmentId: laptop.environmentId },
      },
    });
  expect(confirmsInstallPlanCancellation(response(closed), action)).toBe(false);
  expect(
    confirmsInstallPlanCancellation(response({ ...closed, cancelledFromRevision: 2 }), action),
  ).toBe(false);
  expect(
    confirmsInstallPlanCancellation(response({ ...closed, cancelledFromRevision: 1 }), action),
  ).toBe(true);
});

it("negotiates optional auto-install preferences across selections, devices, edits and views", () => {
  const decodeRequest = Schema.decodeUnknownSync(JonesInstallPlanRequest);
  const decodeState = Schema.decodeUnknownSync(JonesInstallPlanState);
  const startReq = {
    type: "start" as const,
    origin: "update-button" as const,
    target,
    select: [{ ...select, autoInstall: true }],
  };
  expect(decodeRequest(startReq)).toEqual(startReq);
  const editReq = {
    type: "edit" as const,
    planId,
    expectedRevision: 1,
    select: [],
    deselect: [],
    autoInstall: [{ environmentId, autoInstall: true }],
  };
  expect(decodeRequest(editReq)).toEqual(editReq);
  const advertised = {
    ...state,
    current: { ...plan, devices: [{ ...device, autoInstall: true }] },
    view: { ...state.view, autoInstall: 1 as const },
  };
  expect(decodeState(advertised)).toEqual(advertised);
  expect(() => decodeState({ ...state, view: { ...state.view, autoInstall: 2 } })).toThrow();
});

it("bounds a one-attempt startup limit on the CLI, plan and activation paths", () => {
  const request = Schema.decodeUnknownSync(JonesInstallPlanRequest);
  const cli = Schema.decodeUnknownSync(JonesInstallPlanCliRequest);
  const candidate = { ...target, laptopArtifactId: 17 };
  for (const migrationSeconds of [1, 180, 900, 1800, 0, -1, 1801, 1.5, true, "90"]) {
    const action = {
      type: "set-migration-limit",
      expectedGeneration: "generation-5",
      expectedDocumentRevision: 0,
      target: candidate,
      environmentId,
      migrationSeconds,
    };
    const input = { version: 1, requestId: operationId, type: "jones-install-plan", action };
    const install = { type: "laptop", planId, action: "install", migrationSeconds };
    if (typeof migrationSeconds === "number" && [1, 180, 900, 1800].includes(migrationSeconds)) {
      expect(cli(input)).toEqual(input);
      expect(request(action)).toEqual(action);
      expect(request(install)).toEqual(install);
    } else {
      expect(() => cli(input)).toThrow();
      expect(() => request(action)).toThrow();
      expect(() => request(install)).toThrow();
    }
  }
});

it("negotiates Laptop consent separately and keeps the migration choice on its attempt", () => {
  const request = Schema.decodeUnknownSync(JonesInstallPlanRequest);
  const read = Schema.decodeUnknownSync(JonesInstallPlanState);
  const options = { autoInstall: true, extendedMigration: true };
  const start = {
    type: "start",
    origin: "update-button",
    target: { ...target, laptopArtifactId: 10 },
    select: [],
    laptop: { action: "download", ...options },
  };
  expect(request(start)).toEqual(start);
  const edit = {
    type: "edit",
    planId,
    expectedRevision: 2,
    select: [],
    deselect: [],
    laptop: { autoInstall: false, extendedMigration: true },
  };
  expect(request(edit)).toEqual(edit);
  const install = { type: "laptop", planId, action: "install", extendedMigration: true };
  expect(request(install)).toEqual(install);
  expect(() => request({ ...install, extendedMigration: 3600 })).toThrow();
  const advertised = {
    ...state,
    current: {
      ...plan,
      laptop: {
        ...plan.laptop,
        ...options,
        operations: [
          {
            operationId: planId,
            step: "install",
            requestedAt: plan.createdAt,
            extendedMigration: true,
          },
        ],
      },
    },
    view: { ...state.view, laptopAutoInstall: 1 },
  };
  expect(read(advertised)).toEqual(advertised);
  expect(() => read({ ...state, view: { ...state.view, laptopAutoInstall: 2 } })).toThrow();
});
