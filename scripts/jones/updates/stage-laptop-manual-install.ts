// oxlint-disable effecttsgo/node-builtin-import -- Standalone operator CLI; it stages files and prints commands, never installs.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import { resolveDesktopHome } from "../../../apps/desktop/src/app/DesktopHome.ts";
import { JONES_MACOS_APP_ID, JONES_MACOS_TEAM } from "../signing/policy.ts";

/**
 * Stages a verified Mac desktop artifact for the native helper's manual-install
 * route, using the helper from the artifact's own source revision. It never runs
 * inspect or apply: stopping Jones Code and replacing the app stay with the operator.
 * `--allow-identity-bootstrap` stages the one-time switch to the signed production app.
 */

export const REPOSITORY = "Jones-Systems/Jones-Code";
export const SYSTEM_PYTHON = "/usr/bin/python3";
/** The bundle ID every ad-hoc signed build uses. */
export const LEGACY_APP_ID = "com.t3tools.t3code";
const PRODUCTION_WORKFLOW = ".github/workflows/jones-desktop-signing.yml";
const HELPER_SOURCES = ["jonesNativeHelperSource", "jonesSigningSource", "jonesPairedStateSource"];
const HELPER_SOURCE_DIRECTORY = "apps/desktop/src/jones/updates";
// The helper's definitions end here; its tests already split on this seam.
const HELPER_PARSER_MARKER = "\nparser = argparse.ArgumentParser()\n";
const SHA1 = /^[a-f0-9]{40}$/;
const SHA256 = /^[a-f0-9]{64}$/;

export type StateRecovery = "clone-required" | "clone-or-copy";

export interface ArtifactDescriptor {
  readonly source: string;
  readonly tree: string;
  readonly version: string;
  readonly artifact: string;
  readonly sha256: string;
  readonly signing: unknown;
}

export interface ProcessProof {
  readonly pid: number;
  readonly startSec: number;
  readonly startUsec: number;
  readonly executable: string;
}

export interface CandidateIdentity {
  readonly version: string;
  readonly sourceSha: string;
  readonly sourceTree: string;
  readonly appPath: string;
  readonly executablePath: string;
  readonly bundleIdentifier: string;
  readonly appDigest: string;
}

export interface InstalledManifest {
  readonly [key: string]: unknown;
  readonly owner: string;
  readonly protocol: number;
  readonly sourceSha: string;
  readonly appPath: string;
  readonly executablePath: string;
  readonly bundleIdentifier: string;
}

function fail(message: string): never {
  throw new Error(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates the workflow's ARTIFACT.json against its SOURCE_COMMIT before any file is trusted. */
export function verifyArtifactDescriptor(
  raw: unknown,
  sourceCommit: string,
  expectSource?: string,
): ArtifactDescriptor {
  if (!isRecord(raw)) fail("ARTIFACT.json is not an object.");
  const source = sourceCommit.trim();
  if (!SHA1.test(source)) fail("SOURCE_COMMIT is not a 40-character commit.");
  if (raw.repository !== REPOSITORY) fail(`ARTIFACT.json repository is not ${REPOSITORY}.`);
  if (raw.source !== source) fail("ARTIFACT.json source differs from SOURCE_COMMIT.");
  if (expectSource !== undefined && source !== expectSource)
    fail(`Artifact source ${source} is not the expected ${expectSource}.`);
  if (raw.platform !== "darwin" || raw.architecture !== "arm64")
    fail("Artifact is not the Apple Silicon Mac desktop build.");
  if (typeof raw.tree !== "string" || !SHA1.test(raw.tree)) fail("ARTIFACT.json tree is invalid.");
  if (typeof raw.version !== "string" || !/^[0-9A-Za-z.+-]{1,128}$/.test(raw.version))
    fail("ARTIFACT.json version is invalid.");
  if (raw.artifact !== `T3-Code-${raw.version}-arm64.dmg`)
    fail("ARTIFACT.json does not name this version's desktop DMG.");
  if (typeof raw.sha256 !== "string" || !SHA256.test(raw.sha256))
    fail("ARTIFACT.json sha256 is invalid.");
  return {
    source,
    tree: raw.tree,
    version: raw.version,
    artifact: raw.artifact,
    sha256: raw.sha256,
    signing: raw.signing,
  };
}

/** Accepts only what the protected signing workflow records for its signed, notarized Mac app. */
export function verifyProductionProvenance(raw: unknown): void {
  if (!isRecord(raw)) fail("ARTIFACT.json is not an object.");
  if (
    raw.workflow !== PRODUCTION_WORKFLOW ||
    (raw.event !== "push" && raw.event !== "workflow_dispatch") ||
    raw.ref !== "refs/heads/main"
  )
    fail(`ARTIFACT.json was not produced by ${PRODUCTION_WORKFLOW} on main.`);
  if (raw.signed !== true || raw.notarized !== true)
    fail("ARTIFACT.json does not record a signed and notarized app.");
  if (raw.bundleIdentifier !== JONES_MACOS_APP_ID || raw.teamId !== JONES_MACOS_TEAM)
    fail("ARTIFACT.json does not name the Jones Code production app and team.");
}

/** Signed builds and ad-hoc builds are different artifacts of different workflows. */
export function artifactPattern(runId: string, production: boolean): string {
  return `desktop-mac-${production ? "production-" : ""}arm64-${runId}-*`;
}

/** Parses one `--process-identity` reply and binds it to the installed executable. */
export function parseProcessProof(output: string, installedExecutable: string): ProcessProof {
  const value: unknown = JSON.parse(output);
  if (
    !isRecord(value) ||
    Object.keys(value).sort().join() !== "executable,pid,startSec,startUsec" ||
    !Number.isSafeInteger(value.pid) ||
    !Number.isSafeInteger(value.startSec) ||
    !Number.isSafeInteger(value.startUsec) ||
    typeof value.executable !== "string"
  )
    fail("The helper returned an unknown process identity.");
  if (value.executable !== installedExecutable)
    fail(
      `Process ${String(value.pid)} runs ${value.executable}, not the installed ${installedExecutable}. Pass only Jones Code's own processes.`,
    );
  return value as unknown as ProcessProof;
}

export type ProcessRole = "main" | "backend" | "helper" | "external";

export interface DiscoveredProcess extends ProcessProof {
  readonly role: ProcessRole;
  readonly ppid: number;
}

export type ProcessDiscovery =
  | { readonly status: "running"; readonly processes: readonly DiscoveredProcess[] }
  | { readonly status: "desktop-down"; readonly processes: readonly DiscoveredProcess[] }
  | {
      readonly status: "incomplete" | "failed";
      readonly reason: string;
      readonly processes: readonly DiscoveredProcess[];
    };

const PROCESS_ROLES = new Set<unknown>(["main", "backend", "helper", "external"]);

/** Parses the helper's `--discover-processes` reply for the installed executable. */
export function parseProcessDiscovery(
  output: string,
  installedExecutable: string,
): ProcessDiscovery {
  const value: unknown = JSON.parse(output);
  if (
    !isRecord(value) ||
    value.protocol !== 1 ||
    value.operation !== "discover-processes" ||
    value.executable !== installedExecutable ||
    !Array.isArray(value.processes)
  )
    fail("The helper returned an unknown process discovery.");
  const processes = value.processes.map((entry: unknown) => {
    if (!isRecord(entry) || !PROCESS_ROLES.has(entry.role) || !Number.isSafeInteger(entry.ppid))
      fail("The helper returned an unknown process role.");
    const { role, ppid, ...identity } = entry;
    // Writers must run the installed executable; helpers run other bundle executables.
    const writer = role === "main" || role === "backend";
    const proof = parseProcessProof(
      JSON.stringify(identity),
      writer || typeof identity.executable !== "string" ? installedExecutable : identity.executable,
    );
    return { ...proof, role: role as ProcessRole, ppid: ppid as number };
  });
  switch (value.status) {
    case "running":
    case "desktop-down":
      return { status: value.status, processes };
    case "incomplete":
    case "failed":
      return {
        status: value.status,
        reason: typeof value.reason === "string" ? value.reason : "unknown",
        processes,
      };
    default:
      return fail("The helper returned an unknown process discovery status.");
  }
}

/**
 * Selects the plan's writers from discovery: the live Desktop main process and
 * its backend. Explicit PIDs are cross-checks; each must be one of them.
 */
export function selectPlanProcesses(
  discovery: ProcessDiscovery,
  explicitPids: readonly number[],
): readonly ProcessProof[] {
  if (discovery.status === "failed")
    fail(
      `Jones Code process discovery failed (${discovery.reason}); nothing was staged. Retry, or check the helper's access to this user's processes.`,
    );
  if (discovery.status === "desktop-down")
    fail(
      "Jones Code is not running: no process runs the installed app. Start Jones Code normally, then stage again.",
    );
  if (discovery.status === "incomplete")
    fail(
      `Jones Code processes run without a live Desktop main process (${discovery.reason}). Quit and reopen Jones Code normally, then stage again.`,
    );
  const writers = discovery.processes.filter(
    (entry) => entry.role === "main" || entry.role === "backend",
  );
  if (writers.filter((entry) => entry.role === "main").length !== 1)
    fail("Discovery did not find exactly one Desktop main process.");
  for (const pid of explicitPids)
    if (!writers.some((entry) => entry.pid === pid))
      fail(
        `--pid ${String(pid)} is not the running Desktop main or backend process of the installed app.`,
      );
  return writers.map(({ pid, startSec, startUsec, executable }) => ({
    pid,
    startSec,
    startUsec,
    executable,
  }));
}

/** Older helper revisions have no discovery; their plans still need explicit PIDs. */
export function helperSupportsDiscovery(helperSource: string): boolean {
  return helperSource.includes("action.add_argument('--discover-processes', action='store_true')");
}

/** An older helper would refuse the flag; staging says so before any plan exists. */
export function helperSupportsIdentityBootstrap(helperSource: string): boolean {
  return helperSource.includes(
    "parser.add_argument('--allow-identity-bootstrap', action='store_true')",
  );
}

export function parseInstalledManifest(raw: Buffer): InstalledManifest {
  const value: unknown = JSON.parse(raw.toString("utf8"));
  if (!isRecord(value) || value.owner !== "desktop" || value.protocol !== 1)
    fail("The active install record is not an adopted desktop install.");
  for (const key of ["sourceSha", "appPath", "executablePath", "bundleIdentifier"])
    if (typeof value[key] !== "string" || value[key] === "")
      fail(`The active install record lacks ${key}.`);
  return value as InstalledManifest;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortKeys(value[key])]),
  );
}

/** Builds the exact plan bytes `manual_install_plan` validates; the plan hash binds them. */
export function buildManualPlan(input: {
  readonly manifestRaw: Buffer;
  readonly installed: InstalledManifest;
  readonly candidate: CandidateIdentity;
  readonly artifactPath: string;
  readonly artifactSha256: string;
  readonly processes: readonly ProcessProof[];
  readonly stateRecovery: StateRecovery;
  readonly identityBootstrap?: boolean;
}): { readonly bytes: Buffer; readonly sha256: string } {
  const { installed, candidate, processes } = input;
  if (processes.length === 0) fail("Capture at least one running Jones Code process.");
  if (new Set(processes.map((proof) => proof.pid)).size !== processes.length)
    fail("Each process may appear only once.");
  const bootstrap = input.identityBootstrap === true;
  if (bootstrap) {
    if (
      installed.bundleIdentifier !== LEGACY_APP_ID ||
      candidate.bundleIdentifier !== JONES_MACOS_APP_ID
    )
      fail(`The identity bootstrap only replaces ${LEGACY_APP_ID} with ${JONES_MACOS_APP_ID}.`);
  } else if (candidate.bundleIdentifier !== installed.bundleIdentifier)
    fail("The candidate bundle identifier differs from the installed app.");
  if (candidate.sourceSha === installed.sourceSha)
    fail(`The Laptop already runs source ${installed.sourceSha}.`);
  if (NodePath.resolve(candidate.appPath) === NodePath.resolve(installed.appPath))
    fail("The candidate must be a separate copy of the app.");
  const plan = {
    protocol: 1,
    restart: "ordinary",
    ...(input.stateRecovery === "clone-required" ? { stateRecovery: "clone-required" } : {}),
    ...(bootstrap ? { identityBootstrap: { from: LEGACY_APP_ID, to: JONES_MACOS_APP_ID } } : {}),
    expectedManifestSha256: sha256(input.manifestRaw),
    installed,
    candidate,
    artifact: { path: input.artifactPath, sha256: input.artifactSha256 },
    processes,
  };
  const bytes = Buffer.from(`${JSON.stringify(sortKeys(plan), undefined, 2)}\n`);
  return { bytes, sha256: sha256(bytes) };
}

export function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./=:-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

export function helperCommands(input: {
  readonly python: string;
  readonly helper: string;
  readonly manifest: string;
  readonly plan: string;
  readonly planSha256: string;
  readonly stateRecovery: StateRecovery;
  readonly identityBootstrap?: boolean;
}): { readonly inspect: string; readonly apply: string } {
  const command = (action: string) =>
    [
      input.python,
      "-I",
      "-B",
      input.helper,
      "--manifest",
      input.manifest,
      action,
      input.plan,
      "--plan-sha256",
      input.planSha256,
      ...(input.stateRecovery === "clone-required" ? ["--require-clone"] : []),
      ...(input.identityBootstrap === true ? ["--allow-identity-bootstrap"] : []),
    ]
      .map(shellQuote)
      .join(" ");
  return { inspect: command("--inspect-manual-install"), apply: command("--manual-install") };
}

function sha256(bytes: Buffer): string {
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

async function fileSha256(path: string): Promise<string> {
  const hash = NodeCrypto.createHash("sha256");
  for await (const chunk of NodeFS.createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

function run(
  command: string,
  args: readonly string[],
  options: { readonly cwd?: string; readonly quiet?: boolean } = {},
): { readonly stdout: string; readonly stderr: string } {
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd: options.cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error !== undefined) fail(`${command} could not start: ${result.error.message}`);
  if (result.status !== 0)
    fail(`${command} ${args[0] ?? ""} failed (${result.status}): ${result.stderr.trim()}`);
  if (options.quiet !== true && result.stderr.trim() !== "") process.stderr.write(result.stderr);
  return { stdout: result.stdout, stderr: result.stderr };
}

/** Writes helper.py from the helper sources at `revision`, not from the working tree. */
export async function materializeHelper(input: {
  readonly repo: string;
  readonly revision: string;
  readonly directory: string;
}): Promise<{ readonly path: string; readonly sha256: string }> {
  const sourceDirectory = NodePath.join(input.directory, "helper-source");
  await NodeFSP.mkdir(sourceDirectory, { mode: 0o700 });
  for (const name of HELPER_SOURCES) {
    const content = NodeChildProcess.execFileSync(
      "git",
      ["-C", input.repo, "show", `${input.revision}:${HELPER_SOURCE_DIRECTORY}/${name}.ts`],
      { maxBuffer: 16 * 1024 * 1024 },
    );
    await NodeFSP.writeFile(NodePath.join(sourceDirectory, `${name}.ts`), content, {
      flag: "wx",
      mode: 0o600,
    });
  }
  const module = (await import(
    NodeURL.pathToFileURL(NodePath.join(sourceDirectory, "jonesNativeHelperSource.ts")).href
  )) as { readonly jonesNativeHelperSource?: unknown };
  const source = module.jonesNativeHelperSource;
  if (typeof source !== "string" || source.split(HELPER_PARSER_MARKER).length !== 2)
    fail("The helper at this revision has an unsupported layout; stage this install by hand.");
  const path = NodePath.join(input.directory, "helper.py");
  await NodeFSP.writeFile(path, source, { flag: "wx", mode: 0o700 });
  return { path, sha256: sha256(Buffer.from(source)) };
}

// Uses the helper's own app_digest and bundle_identity so the plan matches what
// that revision's inspect verifies, including the packaged jonesSource stamp.
const CANDIDATE_IDENTITY_PY = String.raw`
import json, pathlib, plistlib, sys
helper, app, version, source, tree = sys.argv[1:6]
text = pathlib.Path(helper).read_text(encoding='utf8')
scope = {'__name__': 'jones_native_helper_definitions'}
exec(compile(text.split(MARKER, 1)[0], helper, 'exec'), scope)
info = plistlib.loads((pathlib.Path(app) / 'Contents/Info.plist').read_bytes())
candidate = {'version': version, 'sourceSha': source, 'sourceTree': tree, 'appPath': app,
             'executablePath': str(pathlib.Path(app) / 'Contents/MacOS' / info['CFBundleExecutable']),
             'bundleIdentifier': info['CFBundleIdentifier']}
scope['bundle_identity'](candidate, stable=False)
candidate['appDigest'] = scope['app_digest'](app)
print(json.dumps(candidate))
`.replace("MARKER", JSON.stringify(HELPER_PARSER_MARKER));

export function readCandidateIdentity(input: {
  readonly python: string;
  readonly helper: string;
  readonly appPath: string;
  readonly artifact: Pick<ArtifactDescriptor, "version" | "source" | "tree">;
}): CandidateIdentity {
  const output = run(
    input.python,
    [
      "-I",
      "-B",
      "-c",
      CANDIDATE_IDENTITY_PY,
      input.helper,
      input.appPath,
      input.artifact.version,
      input.artifact.source,
      input.artifact.tree,
    ],
    { quiet: true },
  ).stdout;
  const candidate = JSON.parse(output.trim()) as CandidateIdentity;
  if (!SHA256.test(candidate.appDigest)) fail("The helper returned an invalid app digest.");
  return candidate;
}

async function emptyDirectory(path: string): Promise<string> {
  const resolved = NodePath.resolve(path);
  try {
    if ((await NodeFSP.readdir(resolved)).length > 0) fail(`${resolved} is not empty.`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await NodeFSP.mkdir(resolved, { recursive: true, mode: 0o700 });
  }
  return resolved;
}

async function locateArtifactDirectory(directory: string): Promise<string> {
  if (NodeFS.existsSync(NodePath.join(directory, "ARTIFACT.json"))) return directory;
  const children = (await NodeFSP.readdir(directory, { withFileTypes: true })).filter((entry) =>
    entry.isDirectory(),
  );
  if (children.length !== 1) fail(`Expected one desktop artifact in ${directory}.`);
  return NodePath.join(directory, children[0]!.name);
}

const USAGE = `Usage: node scripts/jones/updates/stage-laptop-manual-install.ts \\
  (--run-id RUN_ID | --artifact-dir DIR) [--pid PID ...] \\
  [--expect-source SHA] [--state-recovery clone-required|clone-or-copy] \\
  [--stage-dir DIR] [--manifest PATH] [--repo PATH] [--allow-identity-bootstrap]

Stages a manual Laptop install of a Mac Desktop Artifact build and prints the
native helper's inspect and apply commands. It does not stop, install or launch
anything. The helper discovers the running Desktop main process and its backend
from this user's processes that run the installed app; staging refuses when
Jones Code is not running or discovery fails. Each optional --pid must be one
of those processes. Helpers from revisions without discovery need --pid for
the Desktop main process and its backend. --run-id downloads
desktop-mac-arm64-RUN_ID-* with gh, or desktop-mac-production-arm64-RUN_ID-*
when the installed app is the signed one.

--allow-identity-bootstrap stages the one-time switch from ${LEGACY_APP_ID} to
the signed ${JONES_MACOS_APP_ID}. It accepts only a production signing
artifact. See docs/operations/macos-signing.md.
`;

export function defaultInstallManifest(t3Home: string | undefined, homeDirectory: string): string {
  return NodePath.resolve(
    resolveDesktopHome(t3Home, homeDirectory, NodePath.join),
    "runtime/jones-active-install.json",
  );
}

export async function main(argv: readonly string[]): Promise<void> {
  const { values } = NodeUtil.parseArgs({
    args: [...argv],
    options: {
      "run-id": { type: "string" },
      "artifact-dir": { type: "string" },
      pid: { type: "string", multiple: true },
      "expect-source": { type: "string" },
      "state-recovery": { type: "string", default: "clone-required" },
      "stage-dir": { type: "string" },
      manifest: { type: "string" },
      repo: { type: "string" },
      "allow-identity-bootstrap": { type: "boolean" },
      help: { type: "boolean" },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.help === true) {
    process.stdout.write(USAGE);
    return;
  }
  // oxlint-disable-next-line t3code/no-global-process-runtime -- This standalone CLI must refuse on the actual host before any macOS tool runs.
  if (process.platform !== "darwin") fail("Run this on the Laptop (macOS).");
  if ((values["run-id"] === undefined) === (values["artifact-dir"] === undefined))
    fail(`Pass exactly one of --run-id or --artifact-dir.\n\n${USAGE}`);
  if (values["run-id"] !== undefined && !/^[1-9][0-9]{0,19}$/.test(values["run-id"]))
    fail("--run-id must be a workflow run number.");
  const stateRecovery = values["state-recovery"];
  if (stateRecovery !== "clone-required" && stateRecovery !== "clone-or-copy")
    fail("--state-recovery must be clone-required or clone-or-copy.");
  const pids = (values.pid ?? []).map((pid) =>
    /^[1-9][0-9]{0,9}$/.test(pid) ? pid : fail(`--pid ${pid} is not a process ID.`),
  );
  if (values["expect-source"] !== undefined && !SHA1.test(values["expect-source"]))
    fail("--expect-source must be a 40-character commit.");

  const home = NodeOS.homedir();
  const manifest =
    values.manifest === undefined
      ? defaultInstallManifest(process.env.T3CODE_HOME, home)
      : NodePath.resolve(values.manifest);
  const repo = NodePath.resolve(
    values.repo ?? NodePath.join(import.meta.dirname, "..", "..", ".."),
  );
  const stage =
    values["stage-dir"] === undefined
      ? await NodeFSP.mkdtemp(NodePath.join(home, "Library/Caches/jones-manual-install-"))
      : await emptyDirectory(values["stage-dir"]);
  await NodeFSP.chmod(stage, 0o700);
  const log = (line: string) => process.stdout.write(`${line}\n`);
  log(`Stage directory: ${stage}`);
  try {
    await stageInstall({
      runId: values["run-id"],
      artifactDir: values["artifact-dir"],
      expectSource: values["expect-source"],
      stage,
      repo,
      manifest,
      pids,
      stateRecovery,
      identityBootstrap: values["allow-identity-bootstrap"] === true,
      log,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${message}\nStaged files remain in ${stage}; remove it when no longer needed.`,
      {
        cause: error,
      },
    );
  }
}

async function stageInstall(input: {
  readonly runId: string | undefined;
  readonly artifactDir: string | undefined;
  readonly expectSource: string | undefined;
  readonly stage: string;
  readonly repo: string;
  readonly manifest: string;
  readonly pids: readonly string[];
  readonly stateRecovery: StateRecovery;
  readonly identityBootstrap: boolean;
  readonly log: (line: string) => void;
}): Promise<void> {
  // Each process is also re-proved live, and the Desktop roles complete, by the
  // helper's inspect; staging only selects them.
  const { runId, artifactDir, expectSource, stage, repo, manifest, pids, stateRecovery, log } =
    input;
  const { identityBootstrap } = input;
  const manifestRaw = await NodeFSP.readFile(manifest);
  const installed = parseInstalledManifest(manifestRaw);
  if (identityBootstrap && installed.bundleIdentifier !== LEGACY_APP_ID)
    fail(
      `The installed app is ${installed.bundleIdentifier}; the identity bootstrap is not needed.`,
    );
  const production = identityBootstrap || installed.bundleIdentifier === JONES_MACOS_APP_ID;

  let artifactDirectory: string;
  if (runId !== undefined) {
    const download = NodePath.join(stage, "artifact");
    await NodeFSP.mkdir(download, { mode: 0o700 });
    const pattern = artifactPattern(runId, production);
    log(`Downloading ${pattern} ...`);
    run("gh", [
      "run",
      "download",
      runId,
      "--repo",
      REPOSITORY,
      "--pattern",
      pattern,
      "--dir",
      download,
    ]);
    artifactDirectory = await locateArtifactDirectory(download);
  } else {
    artifactDirectory = NodePath.resolve(artifactDir!);
  }

  const provenance: unknown = JSON.parse(
    await NodeFSP.readFile(NodePath.join(artifactDirectory, "ARTIFACT.json"), "utf8"),
  );
  if (production) verifyProductionProvenance(provenance);
  const artifact = verifyArtifactDescriptor(
    provenance,
    await NodeFSP.readFile(NodePath.join(artifactDirectory, "SOURCE_COMMIT"), "utf8"),
    expectSource,
  );
  const dmg = NodePath.join(artifactDirectory, artifact.artifact);
  const checksumLine = await NodeFSP.readFile(`${dmg}.sha256`, "utf8");
  if (checksumLine.trim().split(/\s+/)[0] !== artifact.sha256)
    fail("The DMG checksum file differs from ARTIFACT.json.");
  const artifactSha256 = await fileSha256(dmg);
  if (artifactSha256 !== artifact.sha256) fail("The DMG bytes differ from ARTIFACT.json sha256.");
  log(`Verified ${artifact.artifact} (${artifact.source}).`);
  run("hdiutil", ["verify", dmg], { quiet: true });

  const mount = NodePath.join(stage, "mount");
  const candidateApp = NodePath.join(stage, "candidate", "Jones Code.app");
  await NodeFSP.mkdir(mount, { mode: 0o700 });
  await NodeFSP.mkdir(NodePath.dirname(candidateApp), { mode: 0o700 });
  run("hdiutil", ["attach", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mount, dmg], {
    quiet: true,
  });
  try {
    const mounted = NodePath.join(mount, "Jones Code.app");
    run("codesign", ["--verify", "--deep", "--strict", mounted], { quiet: true });
    run("ditto", [mounted, candidateApp], { quiet: true });
  } finally {
    run("hdiutil", ["detach", mount], { quiet: true });
  }
  await NodeFSP.rmdir(mount);
  run("codesign", ["--verify", "--deep", "--strict", candidateApp], { quiet: true });
  if (
    artifact.signing === "ad-hoc" &&
    !run("codesign", ["-dv", "--verbose=2", candidateApp], { quiet: true }).stderr.includes(
      "Signature=adhoc",
    )
  )
    fail("ARTIFACT.json records ad hoc signing, but the app's signature is not ad hoc.");
  log("Verified the DMG container and the app's strict signature.");

  try {
    run("git", ["-C", repo, "cat-file", "-e", `${artifact.source}^{commit}`], { quiet: true });
  } catch {
    fail(`Commit ${artifact.source} is not in ${repo}. Run: git -C ${shellQuote(repo)} fetch`);
  }
  const helper = await materializeHelper({ repo, revision: artifact.source, directory: stage });
  log(`Wrote helper.py from ${artifact.source} (sha256 ${helper.sha256}).`);

  const helperSource = await NodeFSP.readFile(helper.path, "utf8");
  if (identityBootstrap && !helperSupportsIdentityBootstrap(helperSource))
    fail(`The helper at ${artifact.source} predates the identity bootstrap; stage a newer build.`);
  let processes: readonly ProcessProof[];
  if (helperSupportsDiscovery(helperSource)) {
    const discovery = parseProcessDiscovery(
      run(
        SYSTEM_PYTHON,
        ["-I", "-B", helper.path, "--manifest", manifest, "--discover-processes"],
        {
          quiet: true,
        },
      ).stdout,
      installed.executablePath,
    );
    processes = selectPlanProcesses(discovery, pids.map(Number));
    log(`Discovered Desktop processes: ${processes.map((proof) => proof.pid).join(", ")}.`);
  } else {
    if (pids.length === 0)
      fail(
        `The helper at ${artifact.source} cannot discover processes; pass --pid for the Desktop main process and its backend.`,
      );
    processes = pids.map((pid) =>
      parseProcessProof(
        run(SYSTEM_PYTHON, ["-I", "-B", helper.path, "--process-identity", pid], { quiet: true })
          .stdout,
        installed.executablePath,
      ),
    );
  }
  const candidate = readCandidateIdentity({
    python: SYSTEM_PYTHON,
    helper: helper.path,
    appPath: candidateApp,
    artifact,
  });
  const plan = buildManualPlan({
    manifestRaw,
    installed,
    candidate,
    artifactPath: dmg,
    artifactSha256,
    processes,
    stateRecovery,
    identityBootstrap,
  });
  const planPath = NodePath.join(stage, "laptop-manual-plan.json");
  await NodeFSP.writeFile(planPath, plan.bytes, { flag: "wx", mode: 0o600 });
  const commands = helperCommands({
    python: SYSTEM_PYTHON,
    helper: helper.path,
    manifest,
    plan: planPath,
    planSha256: plan.sha256,
    stateRecovery,
    identityBootstrap,
  });

  log(`
Staged ${artifact.version} (${artifact.source}) over installed ${installed.sourceSha}.
Plan: ${planPath}
Plan sha256: ${plan.sha256}
State recovery: ${stateRecovery}

Nothing was stopped or installed. Check that no Laptop work would be cut, then:

1. Inspect (read-only; expect "status": "ready"):
${commands.inspect}

${
  identityBootstrap
    ? `2. Apply (replaces the app with the signed one and tries it; approve the macOS
   password prompt with Always Allow). "status": "launched" means the switch is
   committed. Before that, any failure or Ctrl-C restores the previous app and
   database:`
    : `2. Apply (stops the captured processes, keeps recovery material, swaps the app,
   relaunches it; the backend can answer 503 "starting" while migrations run):`
}
${commands.apply}

If Jones Code restarts or the install record changes before apply, run this
script again: the plan binds the captured processes and active install record.
After the relaunched app is healthy, remove ${stage}.`);
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
