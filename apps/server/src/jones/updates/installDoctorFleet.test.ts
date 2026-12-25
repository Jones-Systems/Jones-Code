// oxlint-disable effecttsgo/node-builtin-import -- Serves follower probes over real loopback HTTP and builds a read-only links database.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { it } from "@effect/vitest";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import type { FleetHostStatus } from "@t3tools/contracts/jones/fleet-updates";
import type { PlanDocument } from "@t3tools/shared/jones/installPlanStore";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { afterEach, describe, expect } from "vite-plus/test";

import type { DoctorFinding, RetentionInspection } from "./installDoctorFindings.ts";
import {
  buildFleetReport,
  type FleetObservations,
  type FollowerProbe,
  type FollowerTarget,
  type LocalEvidence,
  planEvidence,
  probeFollower,
  readFleetCredentials,
  readLinkedEnvironments,
  RECOVERY_HEADROOM_BYTES,
  sanitizeFleetFixture,
  storageBudget,
} from "./installDoctorFleet.ts";

const GiB = 1024 ** 3;
const SHA = (char: string) => char.repeat(40);
const uuid = (digit: string) =>
  `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;

const descriptor = (environmentId: string, label = "Mac mini"): ExecutionEnvironmentDescriptor =>
  ({
    environmentId,
    label,
    platform: { os: "darwin", arch: "arm64" },
    serverVersion: "0.1.12-preview.20261022.1",
    jonesSource: { repository: "Jones-Systems/Jones-Code", sha: SHA("a"), tree: SHA("b") },
    capabilities: {},
  }) as unknown as ExecutionEnvironmentDescriptor;

const updateState = (overrides: Record<string, unknown> = {}, recoveryPolicy = true) => ({
  source: "jones-actions",
  channel: "jones-main",
  phase: "no-new",
  capability: {
    check: true,
    download: true,
    install: true,
    operations: 1,
    ...(recoveryPolicy ? { recoveryPolicy: 1 } : {}),
  },
  currentVersion: "0.1.12-preview.20261022.1",
  installedSource: { repository: "Jones-Systems/Jones-Code", sha: SHA("a"), tree: SHA("b") },
  ...overrides,
});

const hostStatus = (
  environmentId: string,
  overrides: Record<string, unknown> = {},
  update: Record<string, unknown> | null = updateState(),
): FleetHostStatus =>
  ({
    operationProtocol: 1,
    planDirectiveProtocol: 1,
    environmentId,
    enrollment: {
      enrollmentId: uuid("a"),
      environmentId,
      enabled: true,
      continueRunningThreads: true,
    },
    operation: null,
    update,
    ...overrides,
  }) as unknown as FleetHostStatus;

const healthyLocal = (overrides: Partial<LocalEvidence> = {}): LocalEvidence => ({
  label: "Laptop",
  environmentId: "env-laptop-real",
  build: { version: "0.1.13", sourceSha: SHA("c"), sourceTree: SHA("d") },
  doctor: {
    kind: "inspected",
    findings: [],
    retention: { status: "proposed", mode: "propose", kept: 1, candidates: 0 },
    transactions: [],
  },
  plan: { kind: "absent" },
  images: [],
  runtimeRoots: ["/Users/alice/.t3/runtime"],
  storage: { kind: "read", availableBytes: 200 * GiB, liveDatabaseBytes: 2 * GiB },
  ...overrides,
});

const target = (environmentId: string, label: string, inPlan = true): FollowerTarget => ({
  environmentId,
  label,
  urls: [`http://127.0.0.1:1/${environmentId}`],
  inPlan,
});
const statusProbe = (environmentId: string, status: FleetHostStatus): FollowerProbe => ({
  kind: "status",
  origin: "http://127.0.0.1:1",
  descriptor: descriptor(environmentId),
  status,
});

const retentionHeld: RetentionInspection = {
  status: "held",
  reason: "Completed manual receipt lacks its recovery pair; preserved.",
};
const retentionFinding: DoctorFinding = {
  severity: "holds-cleanup-only",
  source: "retention",
  reason: retentionHeld.reason,
  fixable: false,
  hint: "Installing is not blocked.",
};

describe("fleet readiness classification", () => {
  it("reports GO and exit 0 when every host is healthy", () => {
    const report = buildFleetReport(healthyLocal(), [
      {
        target: target("env-mini", "Mini"),
        probe: statusProbe("env-mini", hostStatus("env-mini")),
      },
      { target: target("env-vps", "VPS"), probe: statusProbe("env-vps", hostStatus("env-vps")) },
    ]);
    expect(report.verdict).toBe("GO");
    expect(report.exitCode).toBe(0);
    expect(report.hosts.map((host) => [host.label, host.verdict])).toEqual([
      ["Laptop", "GO"],
      ["Mini", "GO"],
      ["VPS", "GO"],
    ]);
    expect(report.hosts[1]).toMatchObject({
      reachability: "reachable",
      build: { version: "0.1.12-preview.20261022.1", sourceSha: SHA("a"), sourceTree: SHA("b") },
      capability: { status: "current", recoveryPolicy: true, operations: true },
    });
  });

  it("keeps a local retention hold and a legacy Oct-22 follower out of blocks-install", () => {
    const report = buildFleetReport(
      healthyLocal({
        doctor: {
          kind: "inspected",
          findings: [retentionFinding],
          retention: retentionHeld,
          transactions: [],
        },
      }),
      [
        {
          target: target("env-mini", "Mini"),
          probe: statusProbe("env-mini", hostStatus("env-mini", {}, updateState({}, false))),
        },
        { target: target("env-vps", "VPS"), probe: statusProbe("env-vps", hostStatus("env-vps")) },
      ],
    );
    const [laptop, mini, vps] = report.hosts;
    expect(laptop?.verdict).toBe("CLEANUP-ONLY");
    expect(laptop?.findings.map((finding) => finding.severity)).toEqual(["holds-cleanup-only"]);
    expect(mini?.verdict).toBe("DEGRADED");
    expect(mini?.capability.status).toBe("degraded-legacy-fallback");
    expect(mini?.findings).toEqual([]);
    expect(vps?.verdict).toBe("GO");
    expect(
      report.hosts.flatMap((host) => host.findings).some((f) => f.severity === "blocks-install"),
    ).toBe(false);
    expect(report.verdict).toBe("DEGRADED");
    expect(report.exitCode).toBe(0);
  });

  it("holds the install on a blocked follower (exit 2)", () => {
    const blocked = hostStatus("env-test", {
      operation: {
        input: {
          operationId: uuid("b"),
          enrollmentId: uuid("a"),
          environmentId: "env-test",
          targetSource: SHA("c"),
          expectedInstalledSource: SHA("a"),
        },
        phase: "install-blocked",
        continueRunningThreads: true,
        currentVersion: "0.1.12",
        reason: "launcher-unconfirmed",
      },
    });
    const report = buildFleetReport(healthyLocal(), [
      { target: target("env-test", "Test"), probe: statusProbe("env-test", blocked) },
    ]);
    expect(report.hosts[1]).toMatchObject({ verdict: "HOLD", operationPhase: "install-blocked" });
    expect(report.hosts[1]?.findings).toEqual([
      expect.objectContaining({
        severity: "blocks-install",
        reason: "launcher-unconfirmed",
        fixable: false,
      }),
    ]);
    expect(report.verdict).toBe("HOLD");
    expect(report.exitCode).toBe(2);
  });

  it.each([
    ["install", { install: false, reason: "bootstrap-required" }],
    ["download", { download: false }],
  ])("holds the install on a follower that cannot %s (exit 2)", (_, missing) => {
    const state = updateState();
    const status = hostStatus(
      "env-vps",
      {},
      { ...state, capability: { ...state.capability, ...missing } },
    );
    const report = buildFleetReport(healthyLocal(), [
      { target: target("env-vps", "VPS"), probe: statusProbe("env-vps", status) },
      // A machine that is only linked still cannot hold the install.
      {
        target: target("env-build", "Build box", false),
        probe: statusProbe("env-build", { ...status, enrollment: null }),
      },
    ]);
    expect(report.hosts[1]).toMatchObject({
      verdict: "HOLD",
      findings: [{ severity: "blocks-install", reason: "bootstrap-required" }],
    });
    expect(report.hosts[2]).toMatchObject({ role: "linked", verdict: "GO", findings: [] });
    expect(report.exitCode).toBe(2);
  });

  it("reports a follower without an update state as could-not-inspect (exit 3)", () => {
    const report = buildFleetReport(healthyLocal(), [
      {
        target: target("env-vps", "VPS"),
        probe: statusProbe("env-vps", hostStatus("env-vps", {}, null)),
      },
    ]);
    expect(report.hosts[1]?.verdict).toBe("COULD-NOT-INSPECT");
    expect(report.exitCode).toBe(3);
  });

  it("reports an unreachable follower as could-not-inspect (exit 3), never as healthy", () => {
    const report = buildFleetReport(healthyLocal(), [
      {
        target: target("env-vps", "VPS"),
        probe: { kind: "failed", reachability: "unreachable", reason: "unreachable" },
      },
    ]);
    expect(report.hosts[1]).toMatchObject({
      verdict: "COULD-NOT-INSPECT",
      reachability: "unreachable",
      capability: { status: "unknown" },
    });
    expect(report.exitCode).toBe(3);
    expect(report.verdict).toBe("COULD-NOT-INSPECT");
  });

  it("lets a real blocker win over a host that could not be inspected", () => {
    const report = buildFleetReport(healthyLocal(), [
      {
        target: target("env-mini", "Mini"),
        probe: { kind: "failed", reachability: "timeout", reason: "timeout" },
      },
      {
        target: target("env-vps", "VPS"),
        probe: statusProbe("env-vps", hostStatus("env-vps", {}, updateState({ phase: "blocked" }))),
      },
    ]);
    expect(report.exitCode).toBe(2);
    expect(report.verdict).toBe("HOLD");
  });

  it("exits 1 when only local fixable entries block", () => {
    const fixable: DoctorFinding = {
      severity: "blocks-install",
      source: "transaction",
      store: "manual",
      transactionId: "e".repeat(64),
      class: "abort-clean",
      reason: "pre-swap-invariants-proved",
      fixable: true,
      hint: "fix it",
    };
    const report = buildFleetReport(
      healthyLocal({
        doctor: {
          kind: "inspected",
          findings: [fixable],
          retention: { status: "proposed", mode: "propose", kept: 0, candidates: 0 },
          transactions: [],
        },
      }),
      [],
    );
    expect(report.exitCode).toBe(1);
    expect(report.hosts[0]?.findings[0]).toMatchObject({
      fixable: true,
      subject: `manual ${"e".repeat(12)}`,
    });
  });

  it("reports a local doctor that could not run, plus missing DMG and storage readings", () => {
    const report = buildFleetReport(
      healthyLocal({
        doctor: { kind: "failed", reason: "No desktop install record" },
        images: undefined,
        storage: { kind: "unavailable", reason: "storage-unreadable (EACCES)" },
      }),
      [],
    );
    expect(report.hosts[0]?.findings.map((finding) => [finding.source, finding.severity])).toEqual([
      ["doctor", "could-not-inspect"],
      ["dmg", "could-not-inspect"],
      ["storage", "could-not-inspect"],
    ]);
    expect(report.exitCode).toBe(3);
  });

  it("reports an attached Jones-owned DMG as cleanup only", () => {
    const report = buildFleetReport(
      healthyLocal({
        images: [
          { path: "/Users/alice/.t3/runtime/jones-updates/staging/x.dmg", devices: ["/dev/disk9"] },
          { path: "/Volumes/Other/unrelated.dmg", devices: ["/dev/disk8"] },
        ],
      }),
      [],
    );
    expect(report.hosts[0]).toMatchObject({ attachedDmgs: 1, verdict: "CLEANUP-ONLY" });
    expect(report.exitCode).toBe(0);
  });

  it("reports the live database clone/copy budget from free space", () => {
    const tight = storageBudget({
      kind: "read",
      availableBytes: 3 * GiB,
      liveDatabaseBytes: 4 * GiB,
    });
    expect(tight).toEqual({
      availableBytes: 3 * GiB,
      liveDatabaseBytes: 4 * GiB,
      copyRequiredBytes: 4 * GiB + RECOVERY_HEADROOM_BYTES,
      cloneRequiredBytes: RECOVERY_HEADROOM_BYTES,
      headroomBytes: RECOVERY_HEADROOM_BYTES,
    });
    const warned = buildFleetReport(
      healthyLocal({
        storage: { kind: "read", availableBytes: 3 * GiB, liveDatabaseBytes: 4 * GiB },
      }),
      [],
    );
    expect(warned.hosts[0]?.warnings[0]).toContain("not the full-copy fallback");
    expect(warned.exitCode).toBe(0);
    const full = buildFleetReport(
      healthyLocal({ storage: { kind: "read", availableBytes: 1024, liveDatabaseBytes: 4 * GiB } }),
      [],
    );
    expect(full.hosts[0]?.findings).toEqual([
      expect.objectContaining({ severity: "blocks-install", reason: "insufficient-free-space" }),
    ]);
    expect(full.exitCode).toBe(2);
  });

  it("does not let a linked machine outside the plan and enrollment hold the install", () => {
    const report = buildFleetReport(healthyLocal(), [
      {
        target: target("env-build", "Build box", false),
        probe: statusProbe(
          "env-build",
          hostStatus("env-build", { enrollment: null }, updateState({ phase: "blocked" })),
        ),
      },
    ]);
    expect(report.hosts[1]).toMatchObject({ role: "linked", verdict: "GO", findings: [] });
    expect(report.exitCode).toBe(0);
  });
});

const lease = {
  claimant: "desktop",
  reservedAt: "2026-10-22T00:00:00.000Z",
  leaseUntil: "2026-10-22T01:00:00.000Z",
};
const plan = (planId: string, devices: ReadonlyArray<Record<string, unknown>>) => ({
  schema: 1,
  planId,
  revision: 3,
  createdAt: "2026-10-22T00:00:00.000Z",
  origin: { kind: "desktop" },
  target: {
    repository: "Jones-Systems/Jones-Code",
    sourceSha: SHA("c"),
    sourceTree: SHA("d"),
    version: "0.1.13",
  },
  from: { version: "0.1.12" },
  laptop: { environmentId: "env-laptop-real", operations: [] },
  devices,
});
const directive = (fence: boolean) => ({
  operationId: uuid("d"),
  step: "directive",
  request: { kind: "plan-directive", input: {} },
  lease,
  ...(fence ? { fence: { lease } } : {}),
  directive: {
    kind: "applied",
    observedAt: "2026-10-22T00:00:00.000Z",
    directive: {},
  },
});
const vpsDevice = (fence: boolean) => ({
  environmentId: "env-vps",
  label: "VPS",
  route: "follower-operations",
  membership: "selected",
  addedAt: "2026-10-22T00:00:00.000Z",
  operations: [directive(fence)],
});
const documentWith = (
  archived: ReadonlyArray<ReturnType<typeof plan>>,
  current: ReturnType<typeof plan> | null = null,
) =>
  ({
    schema: 2,
    documentRevision: 4,
    current,
    last: archived[0] ?? null,
    older: archived.slice(1),
  }) as unknown as PlanDocument;

describe("plan journal evidence", () => {
  it("holds on an unacknowledged archived VPS fence and reports it on the VPS row (exit 2)", () => {
    const document = documentWith([plan(uuid("e"), [vpsDevice(true)])]);
    const evidence = planEvidence(document);
    expect(evidence.summary).toMatchObject({
      status: "closed",
      unacknowledgedFences: 1,
      unresolvedOperations: 0,
    });
    const report = buildFleetReport(healthyLocal({ plan: { kind: "document", document } }), [
      { target: target("env-vps", "VPS"), probe: statusProbe("env-vps", hostStatus("env-vps")) },
    ]);
    const vps = report.hosts[1];
    expect(vps?.verdict).toBe("HOLD");
    expect(vps?.findings).toEqual([
      expect.objectContaining({
        severity: "blocks-install",
        source: "fence",
        reason: "unacknowledged-archived-fence",
      }),
    ]);
    expect(vps?.findings[0]?.hint).toContain("--import-fence");
    expect(report.hosts[0]?.verdict).toBe("GO");
    expect(report.exitCode).toBe(2);
  });

  it("reports the fence on the Laptop when that host is not otherwise listed", () => {
    const document = documentWith([plan(uuid("e"), [vpsDevice(true)])]);
    const report = buildFleetReport(healthyLocal({ plan: { kind: "document", document } }), []);
    expect(report.hosts[0]?.findings.map((finding) => finding.source)).toEqual(["fence"]);
    expect(report.exitCode).toBe(2);
  });

  it("treats an acknowledged fence as settled", () => {
    const acknowledged = {
      ...vpsDevice(true),
      operations: [
        {
          ...directive(true),
          directiveFence: { outcome: "fenced", observedAt: "2026-10-23T00:00:00.000Z" },
        },
      ],
    };
    const document = documentWith([plan(uuid("e"), [acknowledged])]);
    expect(planEvidence(document).findings).toEqual([]);
  });

  it("summarises an open plan and its selected devices as follower targets", () => {
    const document = documentWith([], plan(uuid("f"), [vpsDevice(false)]));
    const evidence = planEvidence(document);
    expect(evidence.summary).toMatchObject({
      status: "open",
      planId: uuid("f"),
      targetVersion: "0.1.13",
    });
    expect(evidence.devices).toEqual([{ environmentId: "env-vps", label: "VPS" }]);
  });

  it("reports an unreadable plan journal as could-not-inspect", () => {
    const report = buildFleetReport(
      healthyLocal({ plan: { kind: "unreadable", message: "The plan journal is invalid." } }),
      [],
    );
    expect(report.hosts[0]?.findings).toEqual([
      expect.objectContaining({ source: "plan", severity: "could-not-inspect" }),
    ]);
    expect(report.exitCode).toBe(3);
  });
});

interface Served {
  readonly origin: string;
  readonly requests: Array<{ readonly url: string; readonly authorization: string | undefined }>;
  readonly close: () => Promise<void>;
}

const servers: Served[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

const serve = async (
  handler: (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => void,
): Promise<Served> => {
  const requests: Served["requests"] = [];
  const server = NodeHttp.createServer((request, response) => {
    requests.push({ url: request.url ?? "", authorization: request.headers.authorization });
    handler(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as NodeNet.AddressInfo;
  const served = {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  servers.push(served);
  return served;
};

const json = (response: NodeHttp.ServerResponse, status: number, body: unknown) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};

const follower = (
  environmentId: string,
  status: (authorization: string | undefined) => [number, unknown],
) =>
  serve((request, response) => {
    if (request.url === "/.well-known/t3/environment")
      return json(response, 200, descriptor(environmentId));
    if (request.url === "/api/jones-fleet-updates" && request.method === "GET") {
      const [code, body] = status(request.headers.authorization);
      return json(response, code, body);
    }
    json(response, 404, {});
  });

const probe = (follow: FollowerTarget, token: string | undefined, timeout?: number) =>
  probeFollower(follow, token, timeout === undefined ? undefined : { timeout }).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
  );

describe("follower probes over loopback HTTP", () => {
  it.effect("reads the descriptor, then the fleet status with the read credential", () =>
    Effect.gen(function* () {
      const host = yield* Effect.promise(() =>
        follower("env-mini", (authorization) =>
          authorization === "Bearer read-token" ? [200, hostStatus("env-mini")] : [401, {}],
        ),
      );
      const result = yield* probe(
        { environmentId: "env-mini", label: "Mini", urls: [host.origin], inPlan: true },
        "read-token",
      );
      expect(result.kind).toBe("status");
      expect(host.requests.map((request) => request.url)).toEqual([
        "/.well-known/t3/environment",
        "/api/jones-fleet-updates",
      ]);
      expect(host.requests[0]?.authorization).toBeUndefined();
    }),
  );

  it.effect("reports auth-unavailable without a credential and never calls the status route", () =>
    Effect.gen(function* () {
      const host = yield* Effect.promise(() =>
        follower("env-mini", () => [200, hostStatus("env-mini")]),
      );
      const result = yield* probe(
        { environmentId: "env-mini", label: "Mini", urls: [host.origin], inPlan: true },
        undefined,
      );
      expect(result).toMatchObject({ kind: "descriptor-only", reachability: "auth-unavailable" });
      expect(host.requests.map((request) => request.url)).toEqual(["/.well-known/t3/environment"]);
    }),
  );

  it.effect("reports a refused credential as auth-unavailable", () =>
    Effect.gen(function* () {
      const host = yield* Effect.promise(() => follower("env-mini", () => [401, {}]));
      const result = yield* probe(
        { environmentId: "env-mini", label: "Mini", urls: [host.origin], inPlan: true },
        "stale",
      );
      expect(result).toMatchObject({ kind: "descriptor-only", reachability: "auth-unavailable" });
    }),
  );

  it.effect("never sends the credential to an address that answers as another environment", () =>
    Effect.gen(function* () {
      const host = yield* Effect.promise(() => follower("env-other", () => [200, {}]));
      const result = yield* probe(
        { environmentId: "env-mini", label: "Mini", urls: [host.origin], inPlan: true },
        "read-token",
      );
      expect(result).toMatchObject({ kind: "failed", reachability: "identity-mismatch" });
      expect(host.requests.every((request) => request.authorization === undefined)).toBe(true);
    }),
  );

  it.effect("does not follow a redirect with the credential", () =>
    Effect.gen(function* () {
      const elsewhere = yield* Effect.promise(() =>
        follower("env-mini", () => [200, hostStatus("env-mini")]),
      );
      const host = yield* Effect.promise(() =>
        serve((request, response) => {
          if (request.url === "/.well-known/t3/environment")
            return json(response, 200, descriptor("env-mini"));
          response.writeHead(307, { location: `${elsewhere.origin}${request.url}` });
          response.end();
        }),
      );
      const result = yield* probe(
        { environmentId: "env-mini", label: "Mini", urls: [host.origin], inPlan: true },
        "read-token",
      );
      expect(result.kind).toBe("descriptor-only");
      expect(elsewhere.requests).toEqual([]);
    }),
  );

  it.live("reports a closed port as unreachable and a silent host as a timeout", () =>
    Effect.gen(function* () {
      const closed = yield* Effect.promise(() => serve(() => undefined));
      yield* Effect.promise(() => closed.close());
      servers.splice(servers.indexOf(closed), 1);
      const unreachable = yield* probe(
        { environmentId: "env-vps", label: "VPS", urls: [closed.origin], inPlan: true },
        "read-token",
      );
      expect(unreachable).toMatchObject({ kind: "failed", reachability: "unreachable" });
      const silent = yield* Effect.promise(() => serve(() => undefined));
      const timedOut = yield* probe(
        { environmentId: "env-vps", label: "VPS", urls: [silent.origin], inPlan: true },
        "read-token",
        200,
      );
      expect(timedOut).toMatchObject({ kind: "failed", reachability: "timeout" });
    }),
  );

  it.effect("refuses plain http outside loopback and Tailscale without connecting", () =>
    Effect.gen(function* () {
      const result = yield* probe(
        {
          environmentId: "env-vps",
          label: "VPS",
          urls: ["http://vps.example.com:3773"],
          inPlan: true,
        },
        "read-token",
      );
      expect(result).toMatchObject({ kind: "failed", reachability: "insecure-address" });
      const none = yield* probe(
        { environmentId: "env-vps", label: "VPS", urls: [], inPlan: true },
        undefined,
      );
      expect(none).toMatchObject({ kind: "failed", reachability: "no-address" });
    }),
  );
});

const tempDir = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fleet-doctor-"));

describe("local fleet sources", () => {
  it("reads linked environments read-only, without their credentials", () => {
    const directory = tempDir();
    try {
      const file = NodePath.join(directory, "statev2.sqlite");
      const writer = new NodeSqlite.DatabaseSync(file);
      writer.exec(
        "CREATE TABLE jones_peer_environment_links (environment_id TEXT PRIMARY KEY, secret_name TEXT, label TEXT, urls_json TEXT)",
      );
      writer
        .prepare("INSERT INTO jones_peer_environment_links VALUES (?, ?, ?, ?)")
        .run("env-vps", "peer-link-secret", "VPS", JSON.stringify(["https://vps.example.ts.net"]));
      writer.close();
      const before = NodeFS.readFileSync(file);
      expect(readLinkedEnvironments(file)).toEqual({
        kind: "links",
        links: [{ environmentId: "env-vps", label: "VPS", urls: ["https://vps.example.ts.net"] }],
      });
      expect(NodeFS.readFileSync(file).equals(before)).toBe(true);
      expect(readLinkedEnvironments(NodePath.join(directory, "missing.sqlite"))).toEqual({
        kind: "links",
        links: [],
      });
      const corrupt = NodePath.join(directory, "corrupt.sqlite");
      NodeFS.writeFileSync(corrupt, "not a database");
      expect(readLinkedEnvironments(corrupt)).toEqual({
        kind: "unreadable",
        reason: "linked-environments-unreadable",
      });
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("accepts only an owner-only credentials file", async () => {
    const directory = tempDir();
    try {
      const file = NodePath.join(directory, "credentials.json");
      NodeFS.writeFileSync(file, JSON.stringify({ "env-vps": "read-token" }), { mode: 0o644 });
      NodeFS.chmodSync(file, 0o644);
      await expect(readFleetCredentials(file)).rejects.toThrow("owner-only");
      NodeFS.chmodSync(file, 0o600);
      expect([...(await readFleetCredentials(file))]).toEqual([["env-vps", "read-token"]]);
      NodeFS.writeFileSync(file, JSON.stringify({ "env-vps": 42 }));
      await expect(readFleetCredentials(file)).rejects.toThrow("token string");
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("sanitized fleet fixture", () => {
  const TOKEN = "t3s_live_9f8e7d6c5b4a39281706f5e4d3c2b1a0";
  const PRIVATE_TEXT = "please rotate the prod database password tonight";
  const leakyStatus = hostStatus(
    "f2b1c3d4-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
    {
      follower: {
        protocol: 1,
        leaderSource: SHA("c"),
        state: "prepare-blocked",
        reason: `Could not read /Users/alice/.t3/runtime/jones-updates/x from https://alice-mini.tail1234.ts.net:3773 (100.101.102.103) for alice@example.com`,
      },
    },
    updateState({
      message: PRIVATE_TEXT,
      cause: `Thread said: ${PRIVATE_TEXT}`,
      stagedHandle: "/Users/alice/.t3/runtime/jones-updates/staging/handle",
    }),
  );
  const local = healthyLocal({
    environmentId: "0a1b2c3d-4e5f-4a6b-8c7d-8e9fa0b1c2d3",
    doctor: {
      kind: "inspected",
      findings: [
        {
          ...retentionFinding,
          reason: "Receipt at /Users/alice/.t3/runtime/jones-manual-installs/abc held; preserved.",
        },
      ],
      retention: { status: "held", reason: "/Users/alice/.t3/runtime held" },
      transactions: [
        {
          store: "manual",
          transactionId: "f".repeat(64),
          class: "hold",
          reason: "pair-missing",
          diagnostic: `swap failed for alice: ${PRIVATE_TEXT}`,
        },
      ],
    },
  });
  const followersInput = [
    {
      target: {
        environmentId: "f2b1c3d4-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
        label: "Alice's Mac mini",
        urls: ["https://alice-mini.tail1234.ts.net:3773"],
        inPlan: true,
      },
      probe: {
        kind: "status",
        origin: "https://alice-mini.tail1234.ts.net:3773",
        descriptor: descriptor("f2b1c3d4-5e6f-4a7b-8c9d-0e1f2a3b4c5d", "Alice's Mac mini"),
        status: leakyStatus,
      } satisfies FollowerProbe,
    },
    {
      target: {
        environmentId: "c0ffee00-1111-4222-8333-444455556666",
        label: "hetzner-vps-01",
        urls: ["https://100.64.0.7:3773"],
        inPlan: true,
      },
      probe: {
        kind: "failed",
        reachability: "unreachable",
        reason: "unreachable",
      } satisfies FollowerProbe,
    },
  ];
  const report = buildFleetReport(local, followersInput);
  const observations: FleetObservations = {
    local: {
      transactions: local.doctor.kind === "inspected" ? local.doctor.transactions : [],
      retention: { status: "held", reason: "/Users/alice/.t3/runtime held" },
    },
    followers: new Map([
      [
        "f2b1c3d4-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
        {
          descriptor: descriptor("f2b1c3d4-5e6f-4a7b-8c9d-0e1f2a3b4c5d", "Alice's Mac mini"),
          status: leakyStatus,
        },
      ],
    ]),
  };
  const context = {
    secrets: [TOKEN],
    homes: ["/Users/alice", "/Users/alice/.t3"],
    usernames: ["alice"],
  };

  it("replaces hosts with deterministic synthetic labels and keeps replayable shapes", () => {
    const fixture = sanitizeFleetFixture(report, observations, context) as {
      readonly hosts: ReadonlyArray<Record<string, unknown>>;
    };
    expect(fixture.hosts.map((host) => host.host)).toEqual([
      "host-laptop",
      "host-mini",
      "host-vps",
    ]);
    expect(fixture.hosts.map((host) => host.environmentId)).toEqual([
      "env-host-laptop",
      "env-host-mini",
      "env-host-vps",
    ]);
    const mini = fixture.hosts[1] as { observed: { status: Record<string, unknown> } };
    expect(mini.observed.status).toMatchObject({
      environmentId: "env-host-mini",
      operationProtocol: 1,
      update: { phase: "no-new", capability: { recoveryPolicy: 1 } },
      follower: { state: "prepare-blocked" },
    });
    expect(sanitizeFleetFixture(report, observations, context)).toEqual(fixture);
  });

  it("leaks zero tokens, URLs, addresses, usernames, private paths or message text", () => {
    const text = JSON.stringify(sanitizeFleetFixture(report, observations, context));
    for (const forbidden of [
      TOKEN,
      PRIVATE_TEXT,
      "alice",
      "Alice",
      "/Users/",
      "tail1234",
      "ts.net",
      "https://",
      "http://",
      "100.101.102.103",
      "100.64.0.7",
      "example.com",
      "hetzner",
      "Mac mini",
      "f2b1c3d4-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
      "c0ffee00-1111-4222-8333-444455556666",
      "0a1b2c3d-4e5f-4a6b-8c7d-8e9fa0b1c2d3",
      "Bearer",
      "authorization",
    ])
      expect(text).not.toContain(forbidden);
  });

  it("keeps synthetic labels when the user name is one of their words", () => {
    const fixture = sanitizeFleetFixture(report, observations, {
      ...context,
      usernames: ["test"],
    }) as {
      readonly hosts: ReadonlyArray<{ readonly host: string }>;
    };
    expect(fixture.hosts.map((host) => host.host)).toEqual([
      "host-laptop",
      "host-mini",
      "host-vps",
    ]);
  });

  it("refuses to produce a fixture when a sensitive value would survive", () => {
    // Object keys are structure, not scrubbed text: a secret equal to one cannot be removed.
    expect(() =>
      sanitizeFleetFixture(report, observations, { ...context, secrets: ["operationProtocol"] }),
    ).toThrow("sensitive value");
  });
});
