// oxlint-disable effecttsgo/node-builtin-import -- Synthetic app and helper fixtures; nothing is stopped, installed or launched.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { JONES_MACOS_APP_ID, JONES_MACOS_TEAM } from "../signing/policy.ts";
import {
  LEGACY_APP_ID,
  REPOSITORY,
  artifactPattern,
  buildManualPlan,
  defaultInstallManifest,
  helperCommands,
  helperSupportsDiscovery,
  helperSupportsIdentityBootstrap,
  materializeHelper,
  parseInstalledManifest,
  parseProcessDiscovery,
  parseProcessProof,
  readCandidateIdentity,
  selectPlanProcesses,
  shellQuote,
  verifyArtifactDescriptor,
  verifyProductionProvenance,
  type StateRecovery,
} from "./stage-laptop-manual-install.ts";

const helperSources = NodePath.resolve(
  import.meta.dirname,
  "../../../apps/desktop/src/jones/updates",
);
const source = "a".repeat(40);
const tree = "b".repeat(40);
const version = "0.1.13-preview.20261130.1.1";
const descriptor = {
  repository: REPOSITORY,
  source,
  tree,
  version,
  platform: "darwin",
  architecture: "arm64",
  artifact: `T3-Code-${version}-arm64.dmg`,
  sha256: "c".repeat(64),
  signing: "ad-hoc",
};

const roots = new Set<string>();
afterEach(async () => {
  for (const root of roots) await NodeFSP.rm(root, { recursive: true, force: true });
  roots.clear();
});

// The helper refuses installed apps under a `tmp` path segment, as on Linux os.tmpdir().
async function fixtureRoot(): Promise<string> {
  const parent = NodePath.join(NodeOS.homedir(), ".cache", "jones-updater-test-fixtures");
  await NodeFSP.mkdir(parent, { recursive: true, mode: 0o700 });
  const root = await NodeFSP.mkdtemp(NodePath.join(parent, "stage-manual-"));
  roots.add(root);
  return root;
}

async function syntheticApp(
  appPath: string,
  identity: { version: string; sha: string; tree: string; bundleIdentifier: string },
): Promise<void> {
  await NodeFSP.mkdir(NodePath.join(appPath, "Contents/MacOS"), { recursive: true });
  await NodeFSP.mkdir(NodePath.join(appPath, "Contents/Resources"), { recursive: true });
  await NodeFSP.writeFile(
    NodePath.join(appPath, "Contents/Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>Jones Code</string>
<key>CFBundleIdentifier</key><string>${identity.bundleIdentifier}</string>
<key>CFBundleShortVersionString</key><string>${identity.version}</string>
</dict></plist>
`,
  );
  await NodeFSP.writeFile(NodePath.join(appPath, "Contents/MacOS/Jones Code"), identity.version, {
    mode: 0o755,
  });
  const payload = Buffer.from(
    JSON.stringify({
      version: identity.version,
      jonesSource: { repository: REPOSITORY, sha: identity.sha, tree: identity.tree },
    }),
  );
  const header = Buffer.from(
    JSON.stringify({ files: { "package.json": { offset: "0", size: payload.length } } }),
  );
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(header.length + 8, 4);
  prefix.writeUInt32LE(header.length + 4, 8);
  prefix.writeUInt32LE(header.length, 12);
  await NodeFSP.writeFile(
    NodePath.join(appPath, "Contents/Resources/app.asar"),
    Buffer.concat([prefix, header, payload]),
  );
}

// Materializes from a commit in a fixture repository, independent of the CI checkout's shape.
async function committedHelper(root: string) {
  const repo = NodePath.join(root, "repo");
  const target = NodePath.join(repo, "apps/desktop/src/jones/updates");
  await NodeFSP.mkdir(target, { recursive: true });
  for (const name of ["jonesNativeHelperSource", "jonesSigningSource", "jonesPairedStateSource"])
    await NodeFSP.copyFile(
      NodePath.join(helperSources, `${name}.ts`),
      NodePath.join(target, `${name}.ts`),
    );
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "--quiet");
  git("add", ".");
  git(
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--no-verify",
    "--quiet",
    "-m",
    "helper",
  );
  const revision = git("rev-parse", "HEAD");
  // A later working-tree edit must not leak into the materialized revision.
  await NodeFSP.writeFile(NodePath.join(target, "jonesNativeHelperSource.ts"), "export {};\n");
  return materializeHelper({
    repo,
    revision,
    directory: await NodeFSP.mkdtemp(NodePath.join(root, "stage-")),
  });
}

// Runs the helper's real manual-install inspect; only macOS process and
// LaunchServices probes are replaced, as in the helper's own fixtures.
const INSPECT_PY = String.raw`
import json, pathlib, sys
helper, manifest, plan, plan_sha, recovery = sys.argv[1:6]
bootstrap = sys.argv[6:] == ['bootstrap']
text = pathlib.Path(helper).read_text(encoding='utf8')
scope = {'__name__': 'jones_native_helper_definitions'}
exec(compile(text.split('\nparser = argparse.ArgumentParser()\n', 1)[0], helper, 'exec'), scope)
scope['manifest_path'] = pathlib.Path(manifest)
scope['alive'] = lambda proof, deadline=None: True
# The captured process is the live Desktop main role; the real kernel probe is replaced.
captured = json.loads(pathlib.Path(plan).read_text())['processes']
scope['discover_installed_processes'] = lambda active: {'status': 'running',
    'processes': [dict(proof, role='main', ppid=1) for proof in captured]}
scope['launch_services_available'] = lambda: True
scope['darwin_clonefile'] = lambda: None
# The synthetic candidate is unsigned; the signature checks have their own tests.
if bootstrap: scope['verify_production_signature'] = lambda app: None
print(json.dumps(scope['manual_install'](plan, plan_sha, clone_required=recovery == 'clone-required', bootstrap=bootstrap)))
`;

describe("stage-laptop-manual-install", () => {
  it("looks for the active manifest under the desktop's expanded home", () => {
    const home = NodePath.resolve("fixture-home");
    const manifest = "runtime/jones-active-install.json";
    expect(defaultInstallManifest(" ~/Jones ", home)).toBe(NodePath.join(home, "Jones", manifest));
    for (const unset of [undefined, "", "  "]) {
      expect(defaultInstallManifest(unset, home)).toBe(NodePath.join(home, ".t3", manifest));
    }
  });

  it("builds a plan the exact helper revision's manual-install inspect accepts", async () => {
    const root = await fixtureRoot();
    const helper = await committedHelper(root);
    const home = NodePath.join(root, "home");
    const applications = NodePath.join(root, "Applications");
    const installedApp = NodePath.join(applications, "Jones Code.app");
    const candidateApp = NodePath.join(root, "stage-candidate", "Jones Code.app");
    await syntheticApp(installedApp, {
      version: "0.1.12-preview.1.1.1",
      sha: "3".repeat(40),
      tree: "4".repeat(40),
      bundleIdentifier: "com.t3tools.t3code",
    });
    await syntheticApp(candidateApp, {
      version,
      sha: source,
      tree,
      bundleIdentifier: "com.t3tools.t3code",
    });
    await NodeFSP.mkdir(NodePath.join(home, "userdata"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(home, "runtime"), { recursive: true });
    const installedIdentity = readCandidateIdentity({
      python: "python3",
      helper: helper.path,
      appPath: installedApp,
      artifact: { version: "0.1.12-preview.1.1.1", source: "3".repeat(40), tree: "4".repeat(40) },
    });
    const manifestPath = NodePath.join(home, "runtime", "jones-active-install.json");
    const manifestRaw = Buffer.from(
      JSON.stringify({
        ...installedIdentity,
        protocol: 1,
        owner: "desktop",
        home,
        databasePath: NodePath.join(home, "userdata", "state.sqlite"),
        profile: NodePath.join(root, "profile"),
        environmentId: "fixture-environment",
        generation: "1".repeat(64),
        transactionId: "2".repeat(64),
      }),
    );
    await NodeFSP.writeFile(manifestPath, manifestRaw);
    const installed = parseInstalledManifest(manifestRaw);
    const candidate = readCandidateIdentity({
      python: "python3",
      helper: helper.path,
      appPath: candidateApp,
      artifact: { version, source, tree },
    });
    expect(candidate.executablePath).toBe(NodePath.join(candidateApp, "Contents/MacOS/Jones Code"));
    const dmg = NodePath.join(root, descriptor.artifact);
    await NodeFSP.writeFile(dmg, "synthetic dmg");
    const artifactSha256 = NodeCrypto.createHash("sha256").update("synthetic dmg").digest("hex");
    const processes = [
      parseProcessProof(
        JSON.stringify({
          pid: 4242,
          startSec: 1,
          startUsec: 0,
          executable: installed.executablePath,
        }),
        installed.executablePath,
      ),
    ];

    for (const stateRecovery of ["clone-required", "clone-or-copy"] as StateRecovery[]) {
      const plan = buildManualPlan({
        manifestRaw,
        installed,
        candidate,
        artifactPath: dmg,
        artifactSha256,
        processes,
        stateRecovery,
      });
      expect("stateRecovery" in JSON.parse(plan.bytes.toString())).toBe(
        stateRecovery === "clone-required",
      );
      const planPath = NodePath.join(root, `plan-${stateRecovery}.json`);
      await NodeFSP.writeFile(planPath, plan.bytes);
      const result = NodeChildProcess.execFileSync(
        "python3",
        [
          "-I",
          "-B",
          "-c",
          INSPECT_PY,
          helper.path,
          manifestPath,
          planPath,
          plan.sha256,
          stateRecovery,
        ],
        { encoding: "utf8", timeout: 30_000 },
      );
      const expectedRecovery =
        stateRecovery === "clone-required" ? "clone-required" : "clone-or-copy";
      const inspected = JSON.parse(result);
      // `storage` is the disk-preflight breakdown. Per-volume OS stats
      // (available bytes, device, path) are host-specific, so only their
      // shape is asserted; the computed byte totals are exact.
      const { storage, ...rest } = inspected;
      expect(rest).toEqual({
        protocol: 1,
        operation: "manual-install",
        status: "ready",
        pendingSettlements: [],
        automaticContinuationRequested: false,
        sourceSha: source,
        stateRecovery: expectedRecovery,
      });
      expect(storage).toEqual({
        candidateBytes: expect.any(Number),
        cloneRequiredBytes: expect.any(Number),
        copyRequiredBytes: expect.any(Number),
        headroomBytesPerVolume: expect.any(Number),
        liveDatabaseBytes: expect.any(Number),
        requiredBytes: expect.any(Number),
        stateBytes: expect.any(Number),
        // Reported only when the plan pins `clone-required`.
        ...(stateRecovery === "clone-required" ? { stateRecovery: "clone-required" } : {}),
        volumes: expect.any(Array),
      });
      expect(storage.requiredBytes).toBe(
        stateRecovery === "clone-required" ? storage.cloneRequiredBytes : storage.copyRequiredBytes,
      );
      expect(storage.stateBytes).toBe(0);
      expect(storage.liveDatabaseBytes).toBe(0);
      expect(storage.headroomBytesPerVolume).toBe(268435456);
      for (const volume of storage.volumes) {
        expect(volume).toEqual(
          expect.objectContaining({
            availableBytes: expect.any(Number),
            device: expect.anything(),
            path: expect.any(String),
          }),
        );
      }
    }

    const signedApp = NodePath.join(root, "stage-signed", "Jones Code.app");
    await syntheticApp(signedApp, {
      version,
      sha: source,
      tree,
      bundleIdentifier: JONES_MACOS_APP_ID,
    });
    const signed = readCandidateIdentity({
      python: "python3",
      helper: helper.path,
      appPath: signedApp,
      artifact: { version, source, tree },
    });
    const bootstrapPlan = buildManualPlan({
      manifestRaw,
      installed,
      candidate: signed,
      artifactPath: dmg,
      artifactSha256,
      processes,
      stateRecovery: "clone-required",
      identityBootstrap: true,
    });
    const bootstrapPath = NodePath.join(root, "plan-bootstrap.json");
    await NodeFSP.writeFile(bootstrapPath, bootstrapPlan.bytes);
    const inspected = JSON.parse(
      NodeChildProcess.execFileSync(
        "python3",
        [
          "-I",
          "-B",
          "-c",
          INSPECT_PY,
          helper.path,
          manifestPath,
          bootstrapPath,
          bootstrapPlan.sha256,
          "clone-required",
          "bootstrap",
        ],
        { encoding: "utf8", timeout: 30_000 },
      ),
    );
    expect(inspected).toMatchObject({
      status: "ready",
      identityBootstrap: { from: LEGACY_APP_ID, to: JONES_MACOS_APP_ID },
    });
  });

  it("accepts only the protected signing workflow's artifact for the signed app", () => {
    const provenance = {
      ...descriptor,
      workflow: ".github/workflows/jones-desktop-signing.yml",
      event: "workflow_dispatch",
      ref: "refs/heads/main",
      signed: true,
      notarized: true,
      bundleIdentifier: JONES_MACOS_APP_ID,
      teamId: JONES_MACOS_TEAM,
    };
    expect(() => verifyProductionProvenance(provenance)).not.toThrow();
    expect(() => verifyProductionProvenance({ ...provenance, event: "push" })).not.toThrow();
    for (const [change, message] of [
      [{ workflow: ".github/workflows/artifact-desktop-mac.yml" }, /was not produced by/],
      [{ event: "pull_request" }, /was not produced by/],
      [{ ref: "refs/heads/other" }, /was not produced by/],
      [{ signed: false }, /signed and notarized/],
      [{ notarized: undefined }, /signed and notarized/],
      [{ bundleIdentifier: LEGACY_APP_ID }, /production app and team/],
      [{ teamId: "OTHERTEAM1" }, /production app and team/],
    ] as const)
      expect(() => verifyProductionProvenance({ ...provenance, ...change })).toThrow(message);
    expect(() => verifyProductionProvenance(descriptor)).toThrow(/was not produced by/);
    expect(artifactPattern("42", false)).toBe("desktop-mac-arm64-42-*");
    expect(artifactPattern("42", true)).toBe("desktop-mac-production-arm64-42-*");
  });

  it("refuses a candidate whose packaged source differs from the artifact", async () => {
    const root = await fixtureRoot();
    const helper = await committedHelper(root);
    const appPath = NodePath.join(root, "candidate", "Jones Code.app");
    await syntheticApp(appPath, { version, sha: "9".repeat(40), tree, bundleIdentifier: "x.y" });
    expect(() =>
      readCandidateIdentity({
        python: "python3",
        helper: helper.path,
        appPath,
        artifact: { version, source, tree },
      }),
    ).toThrow(/source or version changed/);
  });

  it("verifies the artifact descriptor against SOURCE_COMMIT and the expected source", () => {
    expect(verifyArtifactDescriptor(descriptor, `${source}\n`, source).artifact).toBe(
      descriptor.artifact,
    );
    for (const [raw, commit, expected, message] of [
      [descriptor, "d".repeat(40), undefined, /differs from SOURCE_COMMIT/],
      [descriptor, source, "e".repeat(40), /not the expected/],
      [{ ...descriptor, repository: "pingdotgg/t3code" }, source, undefined, /repository/],
      [{ ...descriptor, architecture: "x64" }, source, undefined, /Apple Silicon/],
      [{ ...descriptor, artifact: "../T3-Code.dmg" }, source, undefined, /desktop DMG/],
      [{ ...descriptor, sha256: "short" }, source, undefined, /sha256/],
    ] as const)
      expect(() => verifyArtifactDescriptor(raw, commit, expected)).toThrow(message);
  });

  it("binds process proofs to the installed executable and refuses unsafe plans", () => {
    const executable = "/Applications/Jones Code.app/Contents/MacOS/Jones Code";
    expect(() =>
      parseProcessProof(
        JSON.stringify({ pid: 7, startSec: 1, startUsec: 0, executable: "/bin/zsh" }),
        executable,
      ),
    ).toThrow(/not the installed/);
    expect(() =>
      parseProcessProof(JSON.stringify({ pid: 7, identity: "legacy" }), executable),
    ).toThrow(/unknown process identity/);
    const installed = parseInstalledManifest(
      Buffer.from(
        JSON.stringify({
          owner: "desktop",
          protocol: 1,
          sourceSha: source,
          appPath: "/Applications/Jones Code.app",
          executablePath: executable,
          bundleIdentifier: "com.t3tools.t3code",
        }),
      ),
    );
    const candidate = {
      version,
      sourceSha: source,
      sourceTree: tree,
      appPath: "/stage/Jones Code.app",
      executablePath: "/stage/Jones Code.app/Contents/MacOS/Jones Code",
      bundleIdentifier: "com.t3tools.t3code",
      appDigest: "f".repeat(64),
    };
    const base = {
      manifestRaw: Buffer.from("{}"),
      installed,
      candidate,
      artifactPath: "/stage/T3.dmg",
      artifactSha256: "c".repeat(64),
      processes: [{ pid: 7, startSec: 1, startUsec: 0, executable }],
      stateRecovery: "clone-required" as const,
    };
    expect(() => buildManualPlan(base)).toThrow(/already runs/);
    expect(() =>
      buildManualPlan({
        ...base,
        candidate: { ...candidate, sourceSha: "1".repeat(40), bundleIdentifier: "other" },
      }),
    ).toThrow(/bundle identifier/);
    expect(() =>
      buildManualPlan({
        ...base,
        candidate: { ...candidate, sourceSha: "1".repeat(40) },
        processes: [],
      }),
    ).toThrow(/at least one/);
    // The identity change needs its flag, and the flag permits only that one change.
    const signed = {
      ...candidate,
      sourceSha: "1".repeat(40),
      bundleIdentifier: JONES_MACOS_APP_ID,
    };
    expect(() => buildManualPlan({ ...base, candidate: signed })).toThrow(/bundle identifier/);
    for (const change of [
      { candidate: { ...signed, bundleIdentifier: LEGACY_APP_ID } },
      { candidate: signed, installed: { ...installed, bundleIdentifier: JONES_MACOS_APP_ID } },
    ])
      expect(() => buildManualPlan({ ...base, ...change, identityBootstrap: true })).toThrow(
        /only replaces/,
      );
  });

  it("selects the live Desktop main and backend from discovery and refuses incomplete states", async () => {
    const executable = "/Applications/Jones Code.app/Contents/MacOS/Jones Code";
    const helperExecutable =
      "/Applications/Jones Code.app/Contents/Frameworks/Jones Code Helper.app/Contents/MacOS/Jones Code Helper";
    const entry = (pid: number, role: string, ppid: number, path = executable) => ({
      pid,
      startSec: 100 + pid,
      startUsec: 5,
      executable: path,
      role,
      ppid,
    });
    const reply = (status: string, processes: unknown[], reason?: string) =>
      JSON.stringify({
        protocol: 1,
        operation: "discover-processes",
        executable,
        status,
        processes,
        ...(reason === undefined ? {} : { reason }),
      });
    const running = parseProcessDiscovery(
      reply("running", [
        entry(43753, "main", 1),
        entry(43760, "backend", 43753),
        entry(43761, "helper", 43753, helperExecutable),
        entry(50000, "external", 812),
      ]),
      executable,
    );
    const strip = (pid: number) => ({ pid, startSec: 100 + pid, startUsec: 5, executable });
    expect(selectPlanProcesses(running, [])).toEqual([strip(43753), strip(43760)]);
    // Explicit PIDs are cross-checks: a named backend still yields the full writer set.
    expect(selectPlanProcesses(running, [43760])).toEqual([strip(43753), strip(43760)]);
    expect(() => selectPlanProcesses(running, [43761])).toThrow(
      /not the running Desktop main or backend/,
    );
    expect(() => selectPlanProcesses(running, [50000])).toThrow(
      /not the running Desktop main or backend/,
    );
    expect(() =>
      selectPlanProcesses(parseProcessDiscovery(reply("desktop-down", []), executable), []),
    ).toThrow(/not running: no process runs the installed app/);
    expect(() =>
      selectPlanProcesses(
        parseProcessDiscovery(reply("failed", [], "process-inspection-failed"), executable),
        [],
      ),
    ).toThrow(/discovery failed \(process-inspection-failed\)/);
    expect(() =>
      selectPlanProcesses(
        parseProcessDiscovery(
          reply("incomplete", [entry(43760, "external", 812)], "desktop-main-missing"),
          executable,
        ),
        [],
      ),
    ).toThrow(/without a live Desktop main process/);
    // A writer role must run the installed executable.
    expect(() =>
      parseProcessDiscovery(reply("running", [entry(7, "main", 1, "/bin/zsh")]), executable),
    ).toThrow(/not the installed/);
    expect(() =>
      parseProcessDiscovery(reply("running", [entry(7, "leader", 1)]), executable),
    ).toThrow(/unknown process role/);
    expect(() =>
      parseProcessDiscovery(JSON.stringify({ protocol: 1, operation: "other" }), executable),
    ).toThrow(/unknown process discovery/);
    const current = await NodeFSP.readFile(
      NodePath.join(helperSources, "jonesNativeHelperSource.ts"),
      "utf8",
    );
    expect(helperSupportsDiscovery(current)).toBe(true);
    expect(helperSupportsIdentityBootstrap(current)).toBe(true);
    expect(helperSupportsIdentityBootstrap("parser.add_argument('--manifest')")).toBe(false);
    expect(helperSupportsDiscovery("parser.add_argument('--manifest')")).toBe(false);
  });

  it("prints exact inspect and apply commands with matching recovery flags", () => {
    const input = {
      python: "/usr/bin/python3",
      helper: "/Users/me/Library/Caches/stage x/helper.py",
      manifest: "/Users/me/.t3/runtime/jones-active-install.json",
      plan: "/Users/me/Library/Caches/stage x/laptop-manual-plan.json",
      planSha256: "a".repeat(64),
    };
    const strict = helperCommands({ ...input, stateRecovery: "clone-required" });
    expect(strict.inspect).toBe(
      `/usr/bin/python3 -I -B '/Users/me/Library/Caches/stage x/helper.py' --manifest /Users/me/.t3/runtime/jones-active-install.json --inspect-manual-install '/Users/me/Library/Caches/stage x/laptop-manual-plan.json' --plan-sha256 ${"a".repeat(64)} --require-clone`,
    );
    expect(strict.apply).toContain(
      "--manual-install '/Users/me/Library/Caches/stage x/laptop-manual-plan.json'",
    );
    expect(strict.apply.endsWith("--require-clone")).toBe(true);
    const copy = helperCommands({ ...input, stateRecovery: "clone-or-copy" });
    expect(copy.inspect).not.toContain("--require-clone");
    expect(copy.apply).not.toContain("--require-clone");
    expect(strict.apply).not.toContain("--allow-identity-bootstrap");
    const bootstrap = helperCommands({
      ...input,
      stateRecovery: "clone-required",
      identityBootstrap: true,
    });
    for (const command of [bootstrap.inspect, bootstrap.apply])
      expect(command.endsWith("--require-clone --allow-identity-bootstrap")).toBe(true);
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
  });
});
