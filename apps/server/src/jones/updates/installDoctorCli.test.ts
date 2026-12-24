// oxlint-disable effecttsgo/node-builtin-import -- Fixture helpers are hashed and checked for the system interpreter.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Command from "effect/cli/Command";
import * as TestConsole from "effect/testing/TestConsole";
import { afterEach, describe, expect } from "vite-plus/test";

import {
  DOCTOR_HELPER_MARKER,
  formatDoctorReport,
  installDoctorCommand,
  RETENTION_HELPER_MARKER,
  selectDoctorHelper,
  type HelperCandidate,
  type InstallDoctorReport,
} from "./installDoctorCli.ts";
import { doctorFindings, type RetentionInspection } from "./installDoctorFindings.ts";
import { FleetNativeReaders } from "./installDoctorFleet.ts";

const sha256 = (content: string) => NodeCrypto.createHash("sha256").update(content).digest("hex");
const helperContent = (body: string, retention = true) =>
  `# ${DOCTOR_HELPER_MARKER}\n${retention ? `# ${RETENTION_HELPER_MARKER}\n` : ""}${body}`;
const candidate = (content: string, overrides: Partial<HelperCandidate> = {}): HelperCandidate => ({
  path: `/home/runtime/jones-updates/activate-v1-${sha256(content)}.py`,
  name: `activate-v1-${sha256(content)}.py`,
  content,
  mode: 0o100600,
  uid: 501,
  mtimeMs: 1,
  ...overrides,
});

const report = (overrides: Partial<InstallDoctorReport> = {}): InstallDoctorReport => ({
  protocol: 1,
  operation: "install-doctor",
  mode: "inspect",
  status: "clean",
  transactions: [],
  ...overrides,
});

describe("selectDoctorHelper", () => {
  it("selects the newest owner-only doctor-capable helper bound to its name", () => {
    const older = candidate(helperContent("older"), { mtimeMs: 1 });
    const newer = candidate(helperContent("newer"), { mtimeMs: 2 });
    expect(selectDoctorHelper([older, newer], 501)).toEqual({
      path: newer.path,
      sha256: sha256(newer.content),
      inspectsRetention: true,
    });
  });

  it("records whether the helper can inspect install retention", () => {
    expect(
      selectDoctorHelper([candidate(helperContent("older", false))], 501)?.inspectsRetention,
    ).toBe(false);
  });

  it.each([
    ["another owner", candidate(helperContent("x"), { uid: 0 })],
    ["group writable", candidate(helperContent("x"), { mode: 0o100620 })],
    ["world writable", candidate(helperContent("x"), { mode: 0o100602 })],
    ["no doctor support", candidate("print('legacy')\n")],
    ["content not matching its name", { ...candidate(helperContent("x")), content: "tampered" }],
    ["unpublished name", candidate(helperContent("x"), { name: "helper.py" })],
  ])("refuses a helper with %s", (_label, rejected) => {
    expect(selectDoctorHelper([rejected], 501)).toBeUndefined();
  });

  it("refuses when the owner is unknown", () => {
    expect(selectDoctorHelper([candidate(helperContent("x"))], undefined)).toBeUndefined();
  });
});

describe("doctor report", () => {
  it("summarises each entry with its invariant reason, its severity and the next step", () => {
    const retention: RetentionInspection = {
      status: "held",
      reason: "Completed manual receipt lacks its recovery pair; preserved.",
    };
    const held = report({
      status: "held",
      active: { version: "1.2.3", sourceSha: "a".repeat(40) },
      transactions: [
        {
          store: "manual",
          transactionId: "b".repeat(64),
          class: "hold",
          reason: "pair-missing",
          phase: "held",
          stoppedAt: "swapped",
          diagnostic: "swap failed",
        },
        {
          store: "warm",
          transactionId: "c".repeat(32),
          class: "roll-forward",
          reason: "reserve-cleanup-held",
        },
      ],
    });
    const text = formatDoctorReport(
      held,
      { path: "/helper.py", sha256: "d".repeat(64), inspectsRetention: true },
      retention,
      doctorFindings(held, retention),
    );
    expect(text).toContain("Install doctor (inspect): held");
    expect(text).toContain(`Active install: 1.2.3 ${"a".repeat(40)}`);
    expect(text).toContain(`manual ${"b".repeat(12)}: hold (pair-missing) phase held/swapped`);
    expect(text).toContain("recorded message: swap failed");
    expect(text).toContain(`warm ${"c".repeat(12)}: roll-forward (reserve-cleanup-held)`);
    expect(text).toContain("Blocks install (blocks-install):");
    expect(text).toContain(`manual ${"b".repeat(12)}: hold (pair-missing)\n    next: `);
    expect(text).toContain(`warm ${"c".repeat(12)}: roll-forward (reserve-cleanup-held), fixable`);
    expect(text).toContain(
      "Holds cleanup only (holds-cleanup-only):\n  install retention: (Completed manual receipt lacks its recovery pair; preserved.)",
    );
    expect(text).toContain("the doctor never changes them");
  });
});

const hasSystemPython = NodeFS.existsSync("/usr/bin/python3");

// Logs each invocation's arguments and answers from a scenario file beside it.
const FAKE_HELPER = `
import json, sys
args = sys.argv[1:]
with open(sys.argv[0] + '.args', 'a') as handle:
    handle.write(json.dumps(args) + '\\n')
with open(sys.argv[0] + '.scenario') as handle:
    scenario = json.load(handle)
if '--inspect-install-retention' in args:
    if scenario['retention'] is None: sys.exit(1)
    print(json.dumps(scenario['retention']))
    sys.exit(0)
fix = '--fix' in args
doctor = scenario['fixed' if fix else 'doctor']
print(json.dumps(dict(doctor, protocol=1, operation='install-doctor', mode='fix' if fix else 'inspect')))
`;

const abortClean = {
  store: "manual",
  transactionId: "e".repeat(64),
  class: "abort-clean",
  reason: "pre-swap-invariants-proved",
};
const proposal = {
  protocol: 1,
  operation: "install-retention",
  mode: "propose",
  execution: "proposal-only",
  keep: ["f".repeat(64)],
  candidates: [],
};
const retentionHeld = {
  protocol: 1,
  operation: "install-retention",
  status: "held",
  reason: "Completed manual receipt lacks its recovery pair; preserved.",
};

interface Scenario {
  readonly doctor: object;
  readonly fixed?: object;
  readonly retention: object | null;
}

const defaultScenario: Scenario = {
  doctor: { status: "fixable", transactions: [abortClean] },
  fixed: {
    status: "clean",
    transactions: [{ ...abortClean, class: "settled", fix: { status: "settled" } }],
  },
  retention: proposal,
};

interface PrintedDoctor {
  readonly status: string;
  readonly helper: { readonly path: string; readonly inspectsRetention: boolean };
  readonly retention: RetentionInspection;
  readonly findings: ReadonlyArray<{ readonly severity: string; readonly source: string }>;
  readonly exitCode: number;
}

const runDoctor = (args: ReadonlyArray<string>) =>
  Command.runWith(installDoctorCommand, { version: "0.0.0" })(["doctor", ...args]).pipe(
    Effect.provideService(HostProcess.Platform, "darwin"),
  );

it.layer(Layer.mergeAll(NodeServices.layer, TestConsole.layer))("install doctor command", (it) => {
  afterEach(() => {
    process.exitCode = undefined;
  });

  const fixture = Effect.fn(function* (helper: string, scenario: Scenario = defaultScenario) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-install-doctor-" });
    const updates = path.join(baseDir, "runtime", "jones-updates");
    yield* fs.makeDirectory(updates, { recursive: true });
    yield* fs.writeFileString(path.join(baseDir, "runtime", "jones-active-install.json"), "{}");
    const helperPath = path.join(updates, `activate-v1-${sha256(helper)}.py`);
    yield* fs.writeFileString(helperPath, helper, { mode: 0o600 });
    yield* fs.chmod(helperPath, 0o600);
    yield* fs.writeFileString(`${helperPath}.scenario`, JSON.stringify(scenario));
    const invocations = fs.readFileString(`${helperPath}.args`).pipe(
      Effect.map((text) =>
        text
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as ReadonlyArray<string>),
      ),
    );
    return { baseDir, helperPath, invocations };
  });

  const printed = Effect.gen(function* () {
    return JSON.parse(String((yield* TestConsole.logLines).at(-1))) as PrintedDoctor;
  });

  it.effect.skipIf(!hasSystemPython)(
    "runs the trusted helper's doctor and retention inspection and exits 1 while proven fixes remain",
    () =>
      Effect.gen(function* () {
        const { baseDir, helperPath, invocations } = yield* fixture(helperContent(FAKE_HELPER));
        const manifest = `${baseDir}/runtime/jones-active-install.json`;
        yield* runDoctor(["--base-dir", baseDir, "--json"]);
        expect(process.exitCode).toBe(1);
        const inspected = yield* printed;
        expect(inspected.status).toBe("fixable");
        expect(inspected.helper).toMatchObject({ path: helperPath, inspectsRetention: true });
        expect(inspected.retention).toEqual({
          status: "proposed",
          mode: "propose",
          kept: 1,
          candidates: 0,
        });
        expect(inspected.findings).toEqual([
          expect.objectContaining({ severity: "blocks-install", source: "transaction" }),
        ]);
        expect(inspected.exitCode).toBe(1);
        // Inspection runs only the doctor and the retention proposal: never a fix or a retirement.
        expect(yield* invocations).toEqual([
          ["--manifest", manifest, "--install-doctor"],
          ["--manifest", manifest, "--inspect-install-retention"],
        ]);

        process.exitCode = undefined;
        yield* runDoctor(["--base-dir", baseDir, "--fix"]);
        expect(process.exitCode).toBeUndefined();
        const text = String((yield* TestConsole.logLines).at(-1));
        expect(text).toContain("Install doctor (fix): clean");
        expect(text).toContain("Install retention: propose mode; 1 kept, 0 cleanup candidates.");
        expect(text).toContain("Result: nothing blocks an install.");
        expect((yield* invocations).slice(2)).toEqual([
          ["--manifest", manifest, "--install-doctor", "--fix"],
          ["--manifest", manifest, "--inspect-install-retention"],
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(!hasSystemPython)(
    "shows the stale selection in JSON and text and escalates a large hold",
    () =>
      Effect.gen(function* () {
        const issue = {
          reason: "stale-attempt-selection:one->missing:abc",
          path: "/fixture/attempt-selections/one.json",
          field: "transactionId",
        };
        const { baseDir } = yield* fixture(helperContent(FAKE_HELPER), {
          doctor: { status: "clean", transactions: [] },
          retention: {
            ...retentionHeld,
            ...issue,
            issues: [issue],
            reclaimableBytes: 20_000_000_001,
          },
        });
        yield* runDoctor(["--base-dir", baseDir, "--json"]);
        const inspected = yield* printed;
        expect(inspected.findings).toMatchObject([
          {
            ...issue,
            class: "stale-attempt-selection",
            severity: "could-not-inspect",
            fixable: false,
          },
        ]);
        expect(inspected.exitCode).toBe(3);
        process.exitCode = undefined;
        yield* runDoctor(["--base-dir", baseDir]);
        const text = String((yield* TestConsole.logLines).at(-1));
        expect(text).toContain(issue.reason);
        expect(text).toContain(issue.path + " (transactionId)");
        expect(text).not.toContain("Blocks install");
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(!hasSystemPython)(
    "reports held retention as a cleanup hold without blocking the install",
    () =>
      Effect.gen(function* () {
        const { baseDir } = yield* fixture(helperContent(FAKE_HELPER), {
          doctor: { status: "clean", transactions: [] },
          retention: retentionHeld,
        });
        yield* runDoctor(["--base-dir", baseDir, "--json"]);
        expect(process.exitCode).toBeUndefined();
        const inspected = yield* printed;
        expect(inspected.findings).toEqual([
          expect.objectContaining({
            severity: "holds-cleanup-only",
            source: "retention",
            reason: retentionHeld.reason,
            fixable: false,
          }),
        ]);
        expect(inspected.exitCode).toBe(0);

        yield* runDoctor(["--base-dir", baseDir]);
        const text = String((yield* TestConsole.logLines).at(-1));
        expect(text).toContain("Install doctor (inspect): clean");
        expect(text).toContain(`install retention: (${retentionHeld.reason})`);
        expect(text).toContain("Result: nothing blocks an install; cleanup is held.");
        expect(text).not.toContain("Blocks install");
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(!hasSystemPython)(
    "keeps a transaction hold blocking when retention is also held",
    () =>
      Effect.gen(function* () {
        const { baseDir } = yield* fixture(helperContent(FAKE_HELPER), {
          doctor: {
            status: "held",
            transactions: [{ ...abortClean, class: "hold", reason: "mid-swap" }],
          },
          retention: retentionHeld,
        });
        yield* runDoctor(["--base-dir", baseDir, "--json"]);
        expect(process.exitCode).toBe(2);
        expect((yield* printed).findings.map((finding) => finding.severity)).toEqual([
          "blocks-install",
          "holds-cleanup-only",
        ]);
      }).pipe(Effect.scoped),
  );

  const expectNotInspected = Effect.fn(function* (retention: object | null) {
    const { baseDir } = yield* fixture(helperContent(FAKE_HELPER), {
      doctor: { status: "clean", transactions: [] },
      retention,
    });
    yield* runDoctor(["--base-dir", baseDir, "--json"]);
    expect(process.exitCode).toBe(3);
    const inspected = yield* printed;
    expect(inspected.retention.status).toBe("could-not-inspect");
    expect(inspected.findings).toEqual([
      expect.objectContaining({ severity: "could-not-inspect", source: "retention" }),
    ]);
  });

  it.effect.skipIf(!hasSystemPython)("exits 3 when the retention inspection fails", () =>
    expectNotInspected(null).pipe(Effect.scoped),
  );

  it.effect.skipIf(!hasSystemPython)(
    "exits 3 without asking a helper that cannot inspect retention",
    () =>
      Effect.gen(function* () {
        const { baseDir, invocations } = yield* fixture(helperContent(FAKE_HELPER, false), {
          doctor: { status: "clean", transactions: [] },
          retention: proposal,
        });
        yield* runDoctor(["--base-dir", baseDir]);
        expect(process.exitCode).toBe(3);
        expect(String((yield* TestConsole.logLines).at(-1))).toContain(
          "install retention: (this helper cannot inspect install retention)",
        );
        expect((yield* invocations).map((args) => args.at(-1))).toEqual(["--install-doctor"]);
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(!hasSystemPython)("runs an explicit --helper that is owner-only", () =>
    Effect.gen(function* () {
      const { baseDir, helperPath } = yield* fixture(helperContent(FAKE_HELPER));
      yield* runDoctor(["--base-dir", baseDir, "--helper", helperPath, "--json"]);
      expect(process.exitCode).toBe(1);
      expect((yield* printed).helper).toMatchObject({ path: helperPath, inspectsRetention: true });
    }).pipe(Effect.scoped),
  );

  it.effect("exits 3 without running anything when no trusted helper exists", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { baseDir, helperPath } = yield* fixture("print('legacy helper')\n");
      yield* runDoctor(["--base-dir", baseDir]);
      expect(process.exitCode).toBe(3);
      expect((yield* TestConsole.errorLines).join("\n")).toContain(
        "No native helper with install doctor support",
      );
      expect(yield* fs.exists(`${helperPath}.args`)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("exits 3 when the base directory has no desktop install record", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-install-doctor-" });
      yield* runDoctor(["--base-dir", baseDir]);
      expect(process.exitCode).toBe(3);
      expect((yield* TestConsole.errorLines).join("\n")).toContain("No desktop install record");
    }).pipe(Effect.scoped),
  );

  it.effect("refuses on a host that is not macOS", () =>
    Effect.gen(function* () {
      yield* Command.runWith(installDoctorCommand, { version: "0.0.0" })(["doctor"]).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
      );
      expect(process.exitCode).toBe(3);
      expect((yield* TestConsole.errorLines).join("\n")).toContain("run it on that Mac");
    }),
  );
});

const FOLLOWER_TOKEN = "t3s_fleet_read_7a6b5c4d3e2f1a0b";
const SHA40 = (char: string) => char.repeat(40);
const fleetDescriptor = (environmentId: string, label: string) => ({
  environmentId,
  label,
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.1.12-preview.20261022.1",
  capabilities: {},
});
const fleetStatus = (
  environmentId: string,
  { recoveryPolicy = true, phase = "no-new", operation = null as object | null } = {},
) => ({
  operationProtocol: 1,
  environmentId,
  enrollment: {
    enrollmentId: "a1111111-1111-4111-8111-111111111111",
    environmentId,
    enabled: true,
    continueRunningThreads: true,
  },
  operation,
  update: {
    source: "jones-actions",
    channel: "jones-main",
    phase,
    capability: {
      check: true,
      download: true,
      install: true,
      operations: 1,
      ...(recoveryPolicy ? { recoveryPolicy: 1 } : {}),
    },
    currentVersion: "0.1.12-preview.20261022.1",
    installedSource: { repository: "Jones-Systems/Jones-Code", sha: SHA40("a"), tree: SHA40("b") },
  },
});

interface FakeFollower {
  readonly environmentId: string;
  readonly label: string;
  /** undefined: nothing listens at its address. */
  readonly status?: object;
}

const serveFollower = (follower: FakeFollower) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const requests: Array<{ readonly method: string; readonly url: string }> = [];
      const server = NodeHttp.createServer((request, response) => {
        requests.push({ method: request.method ?? "", url: request.url ?? "" });
        const send = (code: number, body: unknown) => {
          response.writeHead(code, { "content-type": "application/json" });
          response.end(JSON.stringify(body));
        };
        if (request.url === "/.well-known/t3/environment")
          return send(200, fleetDescriptor(follower.environmentId, follower.label));
        if (request.url === "/api/jones-fleet-updates" && request.method === "GET")
          return request.headers.authorization === `Bearer ${FOLLOWER_TOKEN}`
            ? send(200, follower.status)
            : send(401, {});
        send(404, {});
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const origin = `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`;
      if (follower.status === undefined)
        await new Promise<void>((resolve) => server.close(() => resolve()));
      return { server, origin, requests };
    }),
    ({ server }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            if (!server.listening) return resolve();
            server.close(() => resolve());
          }),
      ),
  );

const syntheticReaders = Effect.provideService(FleetNativeReaders, {
  attachedImages: async () => [],
  availableBytes: async () => 200 * 1024 ** 3,
});

const runFleet = (args: ReadonlyArray<string>) =>
  Command.runWith(installDoctorCommand, { version: "0.0.0" })(["doctor", ...args]).pipe(
    Effect.provideService(HostProcess.Platform, "darwin"),
    syntheticReaders,
  );

interface PrintedFleet {
  readonly verdict: string;
  readonly exitCode: number;
  readonly hosts: ReadonlyArray<{
    readonly label: string;
    readonly verdict: string;
    readonly reachability: string;
    readonly capability: { readonly status: string };
    readonly findings: ReadonlyArray<{ readonly severity: string; readonly reason: string }>;
  }>;
}

it.layer(Layer.mergeAll(NodeServices.layer, TestConsole.layer))("install doctor --fleet", (it) => {
  afterEach(() => {
    process.exitCode = undefined;
  });

  const fleetFixture = Effect.fn(function* (
    followers: ReadonlyArray<FakeFollower>,
    scenario: Scenario = { doctor: { status: "clean", transactions: [] }, retention: proposal },
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fleet-doctor-" });
    const runtime = path.join(baseDir, "runtime");
    const updates = path.join(runtime, "jones-updates");
    yield* fs.makeDirectory(updates, { recursive: true });
    yield* fs.makeDirectory(path.join(baseDir, "userdata"), { recursive: true });
    const manifest = path.join(runtime, "jones-active-install.json");
    yield* fs.writeFileString(
      manifest,
      JSON.stringify({
        environmentId: "env-laptop",
        version: "0.1.13",
        sourceSha: SHA40("c"),
        sourceTree: SHA40("d"),
        profile: path.join(baseDir, "profile"),
      }),
      { mode: 0o600 },
    );
    yield* fs.chmod(manifest, 0o600);
    const helper = helperContent(FAKE_HELPER);
    const helperPath = path.join(updates, `activate-v1-${sha256(helper)}.py`);
    yield* fs.writeFileString(helperPath, helper, { mode: 0o600 });
    yield* fs.chmod(helperPath, 0o600);
    yield* fs.writeFileString(`${helperPath}.scenario`, JSON.stringify(scenario));
    const served = yield* Effect.forEach(followers, serveFollower);
    const database = new NodeSqlite.DatabaseSync(path.join(baseDir, "userdata", "statev2.sqlite"));
    database.exec(
      "CREATE TABLE jones_peer_environment_links (environment_id TEXT PRIMARY KEY, secret_name TEXT, label TEXT, urls_json TEXT)",
    );
    followers.forEach((follower, index) =>
      database
        .prepare("INSERT INTO jones_peer_environment_links VALUES (?, ?, ?, ?)")
        .run(
          follower.environmentId,
          "peer-link-x",
          follower.label,
          JSON.stringify([served[index]!.origin]),
        ),
    );
    database.close();
    const credentials = path.join(baseDir, "fleet-credentials.json");
    yield* fs.writeFileString(
      credentials,
      JSON.stringify(Object.fromEntries(followers.map((f) => [f.environmentId, FOLLOWER_TOKEN]))),
      { mode: 0o600 },
    );
    yield* fs.chmod(credentials, 0o600);
    return { baseDir, credentials, helperPath, served };
  });

  const printedFleet = Effect.gen(function* () {
    return JSON.parse(String((yield* TestConsole.logLines).at(-1))) as PrintedFleet;
  });

  it.effect.skipIf(!hasSystemPython)("reports GO and exits 0 when every host is healthy", () =>
    Effect.gen(function* () {
      const { baseDir, credentials, served } = yield* fleetFixture([
        { environmentId: "env-mini", label: "Mini", status: fleetStatus("env-mini") },
        { environmentId: "env-vps", label: "VPS", status: fleetStatus("env-vps") },
      ]);
      yield* runFleet([
        "--base-dir",
        baseDir,
        "--fleet",
        "--fleet-credentials",
        credentials,
        "--json",
      ]);
      expect(process.exitCode).toBeUndefined();
      const report = yield* printedFleet;
      expect(report.verdict).toBe("GO");
      expect(report.exitCode).toBe(0);
      expect(report.hosts.map((host) => [host.label, host.verdict, host.reachability])).toEqual([
        ["Laptop", "GO", "local"],
        ["Mini", "GO", "reachable"],
        ["VPS", "GO", "reachable"],
      ]);
      // Followers only ever see GETs of their descriptor and fleet status.
      for (const follower of served)
        expect(follower.requests).toEqual([
          { method: "GET", url: "/.well-known/t3/environment" },
          { method: "GET", url: "/api/jones-fleet-updates" },
        ]);
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(!hasSystemPython)(
    "reports a retention hold and a legacy Oct-22 follower as CLEANUP-ONLY and DEGRADED",
    () =>
      Effect.gen(function* () {
        const { baseDir, credentials } = yield* fleetFixture(
          [
            {
              environmentId: "env-mini",
              label: "Mini",
              status: fleetStatus("env-mini", { recoveryPolicy: false }),
            },
            { environmentId: "env-vps", label: "VPS", status: fleetStatus("env-vps") },
          ],
          { doctor: { status: "clean", transactions: [] }, retention: retentionHeld },
        );
        yield* runFleet(["--base-dir", baseDir, "--fleet", "--fleet-credentials", credentials]);
        expect(process.exitCode).toBeUndefined();
        const text = String((yield* TestConsole.logLines).at(-1));
        expect(text).toContain("Fleet install preflight: DEGRADED (exit 0)");
        expect(text).toMatch(/Laptop\s+CLEANUP-ONLY\s+local/);
        expect(text).toMatch(/Mini\s+DEGRADED\s+reachable\s+.*degraded-legacy-fallback/);
        expect(text).toMatch(/VPS\s+GO\s+reachable/);
        expect(text).not.toContain("Blocks install");
        expect(text).toContain(
          "Result: nothing blocks an install on any host; degraded hosts use their legacy recovery fallback; cleanup is held.",
        );
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(!hasSystemPython)("holds with exit 2 on a blocked follower", () =>
    Effect.gen(function* () {
      const { baseDir, credentials } = yield* fleetFixture([
        {
          environmentId: "env-test",
          label: "Test",
          status: fleetStatus("env-test", { phase: "blocked" }),
        },
      ]);
      yield* runFleet([
        "--base-dir",
        baseDir,
        "--fleet",
        "--fleet-credentials",
        credentials,
        "--json",
      ]);
      expect(process.exitCode).toBe(2);
      const report = yield* printedFleet;
      expect(report.verdict).toBe("HOLD");
      expect(report.hosts[1]?.findings).toEqual([
        expect.objectContaining({ severity: "blocks-install", reason: "update-blocked" }),
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(!hasSystemPython)(
    "exits 3 when a follower is unreachable or no read credential is given",
    () =>
      Effect.gen(function* () {
        const { baseDir, credentials } = yield* fleetFixture([
          { environmentId: "env-vps", label: "VPS" },
          { environmentId: "env-mini", label: "Mini", status: fleetStatus("env-mini") },
        ]);
        yield* runFleet([
          "--base-dir",
          baseDir,
          "--fleet",
          "--fleet-credentials",
          credentials,
          "--json",
        ]);
        expect(process.exitCode).toBe(3);
        const report = yield* printedFleet;
        expect(report.verdict).toBe("COULD-NOT-INSPECT");
        expect(report.hosts.find((host) => host.label === "VPS")).toMatchObject({
          verdict: "COULD-NOT-INSPECT",
          reachability: "unreachable",
        });

        process.exitCode = undefined;
        yield* runFleet(["--base-dir", baseDir, "--fleet", "--json"]);
        expect(process.exitCode).toBe(3);
        expect((yield* printedFleet).hosts.find((host) => host.label === "Mini")).toMatchObject({
          reachability: "auth-unavailable",
          capability: { status: "unknown" },
        });
      }).pipe(Effect.scoped),
  );

  it.effect("refuses --fleet with --fix before running anything", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { baseDir, helperPath } = yield* fleetFixture([]);
      yield* runFleet(["--base-dir", baseDir, "--fleet", "--fix"]);
      expect(process.exitCode).toBe(3);
      expect((yield* TestConsole.errorLines).join("\n")).toContain(
        "--fleet is read-only and never changes a follower, so it cannot be combined with --fix",
      );
      expect(yield* fs.exists(`${helperPath}.args`)).toBe(false);

      process.exitCode = undefined;
      yield* runFleet(["--base-dir", baseDir, "--export-fixture", `${baseDir}/f.json`, "--fix"]);
      expect(process.exitCode).toBe(3);
      expect(yield* fs.exists(`${baseDir}/f.json`)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses --fleet-credentials without --fleet", () =>
    Effect.gen(function* () {
      const { baseDir, credentials } = yield* fleetFixture([]);
      yield* runFleet(["--base-dir", baseDir, "--fleet-credentials", credentials]);
      expect(process.exitCode).toBe(3);
      expect((yield* TestConsole.errorLines).join("\n")).toContain(
        "--fleet-credentials applies only to --fleet",
      );
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(!hasSystemPython)(
    "--export-fixture writes owner-only sanitized JSON without tokens, URLs, usernames or paths",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { baseDir, credentials, served } = yield* fleetFixture([
          {
            environmentId: "env-mini-7f3a",
            label: "Mini",
            status: fleetStatus("env-mini-7f3a", { recoveryPolicy: false }),
          },
          { environmentId: "env-vps-91c2", label: "VPS", status: fleetStatus("env-vps-91c2") },
        ]);
        const output = `${baseDir}/fleet-fixture.json`;
        yield* runFleet([
          "--base-dir",
          baseDir,
          "--export-fixture",
          output,
          "--fleet-credentials",
          credentials,
        ]);
        expect(process.exitCode).toBeUndefined();
        expect((yield* TestConsole.errorLines).join("\n")).toContain(
          "sanitized fleet fixture written",
        );
        expect((NodeFS.statSync(output).mode & 0o777).toString(8)).toBe("600");
        const text = yield* fs.readFileString(output);
        const fixture = JSON.parse(text) as {
          readonly sanitized: boolean;
          readonly hosts: ReadonlyArray<{ readonly host: string; readonly verdict: string }>;
        };
        expect(fixture.sanitized).toBe(true);
        expect(fixture.hosts.map((host) => [host.host, host.verdict])).toEqual([
          ["host-laptop", "GO"],
          ["host-mini", "DEGRADED"],
          ["host-vps", "GO"],
        ]);
        for (const forbidden of [
          FOLLOWER_TOKEN,
          baseDir,
          NodeOS.homedir(),
          NodeOS.userInfo().username,
          "127.0.0.1",
          "http://",
          ...served.map((follower) => follower.origin),
          "env-mini-7f3a",
          "env-vps-91c2",
          "env-laptop",
          "activate-v1-",
        ])
          expect(text).not.toContain(forbidden);
      }).pipe(Effect.scoped),
  );
});
