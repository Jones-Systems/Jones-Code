// oxlint-disable effecttsgo/node-builtin-import -- server code uses Node built-ins directly
// This native boundary shares immutable runtime receipts with the detached launcher.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import {
  readJonesArtifactMetadata,
  type JonesStagedArtifact,
} from "@t3tools/shared/jones/jonesActions";
import {
  bootServiceBaseDirOf,
  renderBootServicePlist,
  renderBootServiceUnit,
} from "../../cloud/bootService.ts";
import {
  parseServiceState,
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_STATE_FILE,
} from "../../cloud/serviceProtocol.ts";
import { extractQualifiedLinuxArchive } from "../cloud/qualifiedArchive.ts";
import {
  claimsSignedMacBuild,
  isDesktopMacWorkflow,
  isSignedMacWorkflow,
  SIGNED_MAC_ARTIFACT,
} from "../cloud/macBuild.ts";
import { extractQualifiedDarwinRuntime } from "../cloud/qualifiedDarwinRuntime.ts";
import {
  enrollQualifiedRuntime,
  readQualifiedRuntimeReceipt,
  withQualifiedRuntimeLock,
  type QualifiedRuntimeArtifact,
  type QualifiedRuntimeReceipt,
} from "../cloud/qualifiedRuntime.ts";
import { JONES_BOOT_SERVICE_IDENTITY as identity } from "./identity.ts";
import * as LegacyBootstrap from "./legacyBootstrap.ts";
import * as PrivateSetup from "./privateSetupCompatibility.ts";
import {
  assertLauncherCapabilityDirectory,
  readLauncherCapabilityReceipt,
} from "../cloud/launcherCapability.ts";

import {
  bootstrapLauncherPointer,
  launcherPointerBootstrapPlan,
  readLauncherPointer,
} from "../cloud/launcherPointer.ts";

const repository = "Jones-Systems/Jones-Code";
const hash = /^[a-f0-9]{64}$/;
const source = /^[a-f0-9]{40}$/;
const versionPattern = /^\d+\.\d+\.\d+-preview\.\d{8}\.\d+(?:\.\d+)?$/;
const marker = "# Jones qualified host adoption protocol 1";
export const ADOPTION_RECEIPT = "jones-host-adoption.json";
/** Written only by system-unit adoption; each adoption refuses a home holding the other's receipt. */
export const SYSTEM_ADOPTION_RECEIPT = "jones-system-adoption.json";
export const UPDATE_CAPABILITY_RECEIPT = "jones-update-capability.json";
/** Artifact verification needs only the host identity and its bounded command runner. */
export type ArtifactVerificationHost = Pick<AdoptionHost, "platform" | "architecture" | "run">;
export interface AdoptInput extends LegacyBootstrap.LegacyBootstrapBinding {
  readonly baseDir: string;
  readonly activeArtifactDir: string;
  readonly activeSourceCommit: string;
  readonly launcherArtifactDir: string;
  readonly launcherSourceCommit: string;
  readonly launchdLabel?: "com.t3tools.t3code.service";
  readonly retainedExecutable?: string;
  readonly supersedeExecstart?: boolean;
  readonly dryRun?: boolean;
  readonly launcherPointer?: boolean;
}
export interface AdoptionCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}
export type AdoptionRunner = (input: AdoptionCommand) => Promise<string>;
export interface AdoptionHost {
  readonly platform: "linux" | "darwin";
  readonly architecture: "x64" | "arm64";
  readonly home: string;
  readonly uid: number;
  readonly environmentPath: string;
  readonly run: AdoptionRunner;
  readonly readbackAttempts?: number;
  readonly launcherProcessGuard?: {
    readonly uid: number;
    readonly isOwnedLive: (pid: number) => Promise<boolean>;
  };
  readonly readback: (input: {
    readonly baseDir: string;
    readonly activeVersion: string;
    readonly environmentId: string;
  }) => Promise<{
    readonly processId: number;
    readonly serviceManaged: boolean;
    readonly serverVersion: string;
    readonly environmentId: string;
    readonly port?: number;
  }>;
}
interface ArtifactMetadata {
  readonly schema: 1;
  readonly repository: typeof repository;
  readonly source: string;
  readonly tree: string;
  readonly version: string;
  readonly platform: "linux" | "darwin";
  readonly architecture: "x64" | "arm64";
  readonly workflow: QualifiedRuntimeArtifact["workflow"];
  readonly event: "push" | "schedule" | "workflow_dispatch";
  readonly ref: "refs/heads/main";
  readonly runId: string;
  readonly runAttempt: string;
  readonly artifact: string;
  readonly sha256: string;
}
interface VerifiedArtifact {
  readonly metadata: ArtifactMetadata;
  readonly artifact: Omit<QualifiedRuntimeArtifact, "payloadDirectory">;
  readonly archive: string;
  readonly directory: string;
}
export interface AdoptionPlan {
  readonly baseDir: string;
  readonly environmentId: string;
  readonly activeVersion: string;
  readonly launcherVersion: string;
  readonly servicePath: string;
  readonly serviceContents: string;
  readonly launcherPointer?: ReturnType<typeof launcherPointerBootstrapPlan>;
  readonly effects: ReadonlyArray<string>;
  readonly commands: ReadonlyArray<AdoptionCommand>;
  readonly serviceUnit?: "jones-code.service" | "t3code.service";
  readonly attestation?: "child" | "launcher-only";
  readonly archiveDirectory?: string;
  readonly privateSetupProvenance?: {
    readonly archiveDirectory: string;
    readonly preimage: PrivateSetup.PrivateSetupPreimage;
  };
  readonly legacyLaunchd?: {
    readonly label: string;
    readonly executable: string;
    readonly executableSha256: string;
    readonly port: number;
    readonly archiveDirectory: string;
    readonly plistSha256: string;
    readonly plistMode: number;
  };
  readonly recovery?: ReadonlyArray<string>;
}
// oxlint-disable-next-line effecttsgo/extends-native-error -- legacy Jones error class crosses a Promise or host boundary
export class HostAdoptionError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`Jones host adoption blocked: ${reason}`);
    this.name = "HostAdoptionError";
    this.reason = reason;
  }
}
const refuse = (reason: string): never => {
  throw new HostAdoptionError(reason);
};
const object = (value: unknown): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return refuse("Invalid qualification document.");
  return value as Record<string, unknown>;
};
async function regular(file: string, owner?: number): Promise<NodeFSP.FileHandle> {
  const descriptor = await NodeFSP.open(
    file,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW,
  );
  const stat = await descriptor.stat();
  if (
    !stat.isFile() ||
    stat.size > 2 * 1024 * 1024 * 1024 ||
    (owner !== undefined && (stat.uid !== owner || (stat.mode & 0o077) !== 0 || stat.size > 4096))
  ) {
    await descriptor.close();
    return refuse("Artifact or receipt is not a bounded regular file.");
  }
  return descriptor;
}
export async function readText(file: string, owner?: number): Promise<string> {
  const fd = await regular(file, owner);
  try {
    if ((await fd.stat()).size > 128 * 1024)
      return refuse("Qualification document exceeds its bound.");
    const bytes = await fd.readFile();
    const text = bytes.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(bytes))
      return refuse("Qualification preimage is not exact UTF-8 bytes.");
    return text;
  } finally {
    await fd.close();
  }
}
export async function hashFile(file: string): Promise<string> {
  const fd = await regular(file);
  try {
    const digest = NodeCrypto.createHash("sha256");
    for await (const bytes of fd.createReadStream({ autoClose: false })) digest.update(bytes);
    return digest.digest("hex");
  } finally {
    await fd.close();
  }
}
async function optionalText(file: string, owner?: number): Promise<string | undefined> {
  try {
    return await readText(file, owner);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
function decodeMetadata(
  value: unknown,
  host: ArtifactVerificationHost,
  expected: string,
): ArtifactMetadata {
  const m = object(value);
  const workflow =
    host.platform === "linux" ? ".github/workflows/artifact-cli-linux.yml" : m.workflow;
  if (
    m.schema !== 1 ||
    m.repository !== repository ||
    m.source !== expected ||
    !source.test(String(m.source)) ||
    !source.test(String(m.tree)) ||
    !versionPattern.test(String(m.version)) ||
    m.platform !== host.platform ||
    m.architecture !== host.architecture ||
    m.ref !== "refs/heads/main" ||
    typeof m.runId !== "string" ||
    !/^[1-9]\d*$/.test(m.runId) ||
    typeof m.runAttempt !== "string" ||
    !/^[1-9]\d*$/.test(m.runAttempt) ||
    !Number.isSafeInteger(Number(m.runId)) ||
    !Number.isSafeInteger(Number(m.runAttempt)) ||
    !hash.test(String(m.sha256))
  )
    return refuse("ARTIFACT.json does not bind the exact source and host.");
  const acceptedEvents =
    workflow === ".github/workflows/artifact-cli-mac.yml"
      ? ["workflow_dispatch"]
      : workflow === ".github/workflows/artifact-desktop-mac.yml"
        ? ["push", "schedule"]
        : ["push"];
  if (
    m.workflow !== workflow ||
    (host.platform === "darwin" &&
      workflow !== ".github/workflows/artifact-cli-mac.yml" &&
      !isDesktopMacWorkflow(workflow)) ||
    typeof m.event !== "string" ||
    !acceptedEvents.includes(m.event)
  )
    return refuse("Workflow or event is not an accepted main build.");
  if (isSignedMacWorkflow(workflow) && !claimsSignedMacBuild(m))
    return refuse("The production artifact does not claim the approved signature.");
  const filename = isDesktopMacWorkflow(workflow)
    ? `T3-Code-${m.version}-arm64.dmg`
    : `t3-${m.version}-${host.platform}-${host.architecture}.tar.gz`;
  if (m.artifact !== filename)
    return refuse("Archive filename does not match the workflow and host.");
  return m as unknown as ArtifactMetadata;
}

/** The Actions ZIP digest authenticates embedded metadata; local checksums alone never enroll a runtime. */
export async function verifyAdoptionArtifact(
  directory: string,
  expected: string,
  host: ArtifactVerificationHost,
): Promise<VerifiedArtifact> {
  if (!NodePath.isAbsolute(directory) || (await NodeFSP.realpath(directory)) !== directory)
    return refuse("Artifact directory must be a real absolute path.");
  const metadataText = await readText(NodePath.join(directory, "ARTIFACT.json"));
  const m = decodeMetadata(JSON.parse(metadataText) as unknown, host, expected);
  const api = async (endpoint: string) =>
    object(
      JSON.parse(
        await host.run({
          command: "gh",
          args: [
            "api",
            "--hostname",
            "github.com",
            "--method",
            "GET",
            `repos/${repository}/${endpoint}`,
          ],
        }),
      ) as unknown,
    );
  const run = await api(`actions/runs/${m.runId}`);
  const commit = await api(`git/commits/${m.source}`);
  if (
    run.id !== Number(m.runId) ||
    run.run_attempt !== Number(m.runAttempt) ||
    run.path !== m.workflow ||
    run.head_sha !== m.source ||
    run.head_branch !== "main" ||
    run.event !== m.event ||
    run.status !== "completed" ||
    run.conclusion !== "success" ||
    object(run.repository).full_name !== repository ||
    object(run.head_repository).full_name !== repository ||
    commit.sha !== m.source ||
    object(commit.tree).sha !== m.tree
  )
    return refuse("Actions run, generation or source tree is unqualified.");
  const ci = await api(
    `actions/workflows/ci.yml/runs?head_sha=${m.source}&event=push&branch=main&per_page=100&page=1`,
  );
  if (
    !Array.isArray(ci.workflow_runs) ||
    !ci.workflow_runs
      .map(object)
      .some(
        (check) =>
          check.path === ".github/workflows/ci.yml" &&
          check.head_sha === m.source &&
          check.head_branch === "main" &&
          check.event === "push" &&
          check.status === "completed" &&
          check.conclusion === "success" &&
          object(check.repository).full_name === repository &&
          object(check.head_repository).full_name === repository,
      )
  )
    return refuse("The exact source has no successful canonical main CI run.");
  const listing = await api(`actions/runs/${m.runId}/artifacts?per_page=100&page=1`);
  if (
    !Array.isArray(listing.artifacts) ||
    listing.artifacts.length > 100 ||
    listing.total_count !== listing.artifacts.length
  )
    return refuse("Artifact enumeration is incomplete.");
  const prefix = isSignedMacWorkflow(m.workflow)
    ? SIGNED_MAC_ARTIFACT
    : isDesktopMacWorkflow(m.workflow)
      ? "desktop-mac-arm64"
      : `jones-code-cli-${host.platform === "darwin" ? "mac" : "linux"}-${host.architecture}`;
  const artifactName = `${prefix}-${m.runId}-${m.runAttempt}--${m.version}`;
  const artifacts = listing.artifacts.map(object).filter((a) => a.name === artifactName);
  if (artifacts.length !== 1) return refuse("Exact artifact generation is missing or ambiguous.");
  const a = artifacts[0]!;
  const digest = String(a.digest).replace(/^sha256:/, "");
  const workflowRun = object(a.workflow_run);
  if (
    !Number.isSafeInteger(a.id) ||
    Number(a.id) < 1 ||
    !hash.test(digest) ||
    a.expired !== false ||
    workflowRun.id !== run.id ||
    workflowRun.head_sha !== m.source ||
    workflowRun.head_branch !== "main" ||
    workflowRun.repository_id !== object(run.repository).id ||
    workflowRun.head_repository_id !== object(run.repository).id
  )
    return refuse("Actions artifact identity is unqualified.");
  const zip = NodePath.join(directory, "github-artifact.zip");
  const zipStat = await NodeFSP.lstat(zip);
  if (zipStat.size !== a.size_in_bytes || (await hashFile(zip)) !== digest)
    return refuse("Actions ZIP digest does not match this artifact generation.");
  // The digest check above authenticates the archive. This native read adds only envelope
  // and corruption checks; reopening by pathname is not race protection.
  let embedded: unknown;
  try {
    const bytes = await readJonesArtifactMetadata(zip);
    const text = bytes.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(bytes)) throw new Error("Inexact UTF-8 metadata.");
    embedded = JSON.parse(text) as unknown;
  } catch {
    return refuse("Actions ZIP lacks exact bounded ARTIFACT.json metadata.");
  }
  const original = decodeMetadata(embedded, host, expected);
  for (const key of Object.keys(m) as Array<keyof ArtifactMetadata>)
    if (original[key] !== m[key])
      return refuse("Local metadata differs from the authenticated Actions ZIP.");
  const archive = NodePath.join(directory, m.artifact);
  if ((await hashFile(archive)) !== m.sha256)
    return refuse("Runtime archive differs from the authenticated metadata.");
  return {
    metadata: m,
    archive,
    directory,
    artifact: {
      repository,
      channel: "jones-main",
      version: m.version,
      sourceSha: m.source,
      sourceTree: m.tree,
      installedSourceSha: m.source,
      runId: Number(m.runId),
      runAttempt: Number(m.runAttempt),
      artifactId: Number(a.id),
      workflow: m.workflow,
      artifactDigest: `sha256:${digest}`,
      archiveSha256: m.sha256,
      platform: m.platform,
      architecture: m.architecture,
    },
  };
}

function launchdValue(output: string, key: "path" | "program" | "pid"): string {
  const values = output.split("\n").flatMap((line) => {
    const match = /^\s*(path|program|pid) = (.+)$/.exec(line);
    return match?.[1] === key ? [match[2]!] : [];
  });
  if (values.length !== 1) return refuse("LaunchAgent observation is missing or ambiguous.");
  return values[0]!;
}
async function assertLaunchdArchiveParent(directory: string, uid: number) {
  const parent = NodePath.dirname(directory);
  const stat = await NodeFSP.lstat(parent).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (
    stat !== undefined &&
    (!stat.isDirectory() ||
      stat.isSymbolicLink() ||
      stat.uid !== uid ||
      (stat.mode & 0o077) !== 0 ||
      (await NodeFSP.realpath(parent)) !== parent)
  )
    return refuse("LaunchAgent recovery parent is not an owned private real directory.");
}
async function assertLegacyLaunchdProcess(
  host: AdoptionHost,
  unitPath: string,
  label: string,
  executable: string,
  pid: number,
) {
  const loaded = await host.run({
    command: "launchctl",
    args: ["print", `gui/${host.uid}/${label}`],
  });
  if (
    launchdValue(loaded, "path") !== unitPath ||
    launchdValue(loaded, "program") !== executable ||
    launchdValue(loaded, "pid") !== String(pid)
  )
    return refuse("Loaded legacy LaunchAgent identity differs from the bound runtime.");
  const owner = await host.run({ command: "/bin/ps", args: ["-p", String(pid), "-o", "uid="] });
  const command = await host.run({ command: "/bin/ps", args: ["-p", String(pid), "-o", "comm="] });
  if (owner.trim() !== String(host.uid) || command.trim() !== executable)
    return refuse("Legacy LaunchAgent process owner or executable differs.");
}

async function inspectAdoption(input: AdoptInput, host: AdoptionHost) {
  if (
    !NodePath.isAbsolute(input.baseDir) ||
    !NodePath.isAbsolute(host.home) ||
    !Number.isSafeInteger(host.uid) ||
    host.uid < 1
  )
    return refuse("An absolute home, base and non-root service user are required.");
  const baseDir = await NodeFSP.realpath(input.baseDir);
  if (baseDir !== input.baseDir)
    return refuse("Base directory resolves through an alias; select its exact path.");
  await assertLauncherCapabilityDirectory(baseDir, host.uid);
  if (
    (await optionalText(NodePath.join(baseDir, "runtime", "jones-active-install.json"))) !==
    undefined
  )
    return refuse("This home is desktop-owned.");
  if (
    (await optionalText(NodePath.join(baseDir, "runtime", SYSTEM_ADOPTION_RECEIPT))) !== undefined
  )
    return refuse("A system-unit adoption record owns this home; reconcile it separately.");
  const previousAdoptionText = await optionalText(
    NodePath.join(baseDir, "runtime", ADOPTION_RECEIPT),
  );
  const previousAdoption =
    previousAdoptionText === undefined
      ? undefined
      : object(JSON.parse(previousAdoptionText) as unknown);
  if (
    previousAdoption !== undefined &&
    (previousAdoption.schema !== 1 || previousAdoption.status !== "applied")
  )
    return refuse("Previous adoption has a pending or unknown effect; reconcile it before retry.");
  const legacyMac = input.launchdLabel !== undefined || input.retainedExecutable !== undefined;
  if (
    legacyMac &&
    (host.platform !== "darwin" ||
      input.launchdLabel !== "com.t3tools.t3code.service" ||
      input.retainedExecutable === undefined ||
      input.legacyDirectServe === true ||
      input.serviceUnit !== undefined ||
      input.taskOperationId !== undefined ||
      input.taskHandoffSha256 !== undefined ||
      input.taskDropin !== undefined ||
      (input.preserveDropin?.length ?? 0) !== 0 ||
      input.acceptUnattestedChildCapability === true ||
      previousAdoption !== undefined)
  )
    return refuse(
      "Legacy LaunchAgent adoption requires explicit Mac bindings and no prior adoption or Linux bootstrap flags.",
    );
  const stateText = await readText(NodePath.join(baseDir, "runtime", SERVICE_STATE_FILE));
  const classification = LegacyBootstrap.classifyAdoptionServiceState(stateText, input);
  const legacy = classification.kind === "task-handoff";
  if (legacyMac && (classification.kind !== "native" || classification.state.update !== undefined))
    return refuse(
      "Legacy LaunchAgent adoption requires settled native state with no update block.",
    );
  if (legacy && host.platform !== "linux")
    return refuse("Bound legacy direct-serve bootstrap supports a Linux user unit only.");
  const state = {
    activeVersion:
      classification.kind === "native"
        ? classification.state.activeVersion
        : classification.activeVersion,
  };
  const retainedBackups = legacy
    ? await LegacyBootstrap.assertNoBootstrapHazards(baseDir, host.uid)
    : [];
  if (legacy && input.serviceUnit === undefined)
    return refuse("Legacy bootstrap requires explicit service-unit selection.");
  const serviceUnit = input.serviceUnit ?? "jones-code.service";
  const continuation =
    !legacy &&
    previousAdoption?.archiveDigests !== undefined &&
    previousAdoption.baseDir === baseDir &&
    previousAdoption.serviceUnit === serviceUnit &&
    previousAdoption.activeVersion === state.activeVersion;
  if (
    !["jones-code.service", "t3code.service"].includes(serviceUnit) ||
    (!legacy && !continuation && serviceUnit !== "jones-code.service")
  )
    return refuse(
      "Only a bound legacy bootstrap may select the existing t3code.service user unit.",
    );
  const environmentId = (
    await readText(NodePath.join(baseDir, "userdata", "environment-id"))
  ).trim();
  if (environmentId === "") return refuse("Native environment identity is missing.");
  const running = await host.readback({
    baseDir,
    activeVersion: state.activeVersion,
    environmentId,
  });
  if (
    (legacy || legacyMac ? running.serviceManaged : !running.serviceManaged) ||
    running.serverVersion !== state.activeVersion ||
    running.environmentId !== environmentId ||
    !Number.isSafeInteger(running.processId) ||
    running.processId < 1
  )
    return refuse("The running server does not match this native service state.");
  const dbPath = NodePath.join(baseDir, "userdata", "statev2.sqlite");
  const db = await NodeFSP.lstat(dbPath);
  if (!db.isFile() || db.isSymbolicLink()) return refuse("Native database is not a regular file.");
  const active = await verifyAdoptionArtifact(
    input.activeArtifactDir,
    input.activeSourceCommit,
    host,
  );
  const launcher = await verifyAdoptionArtifact(
    input.launcherArtifactDir,
    input.launcherSourceCommit,
    host,
  );
  if (active.metadata.version !== state.activeVersion)
    return refuse("Active artifact does not match service-state activeVersion.");
  if (
    isSignedMacWorkflow(active.metadata.workflow) &&
    !isSignedMacWorkflow(launcher.metadata.workflow)
  )
    return refuse("A Mac on the signed build does not take an ad-hoc launcher.");
  if (
    launcher.metadata.version === active.metadata.version &&
    launcher.metadata.source !== active.metadata.source
  )
    return refuse("Different artifacts claim the same version.");
  const unattestedPrivateSetup =
    !legacy &&
    !legacyMac &&
    !continuation &&
    PrivateSetup.isUnattestedPrivateSetupArtifact(active.metadata);
  if (
    !legacy &&
    !continuation &&
    input.acceptUnattestedChildCapability === true &&
    !unattestedPrivateSetup
  )
    return refuse(
      "Unattested ordinary adoption is limited to the exact supported private setup artifact.",
    );
  let privateSetupProvenance: AdoptionPlan["privateSetupProvenance"];
  if (unattestedPrivateSetup) {
    if (input.acceptUnattestedChildCapability !== true)
      return refuse("Private setup adoption requires explicit unattested-child acceptance.");
    if (
      (await optionalText(NodePath.join(baseDir, "runtime", UPDATE_CAPABILITY_RECEIPT))) !==
      undefined
    )
      return refuse("The pre-publisher child has an unexpected capability receipt.");
    const preimage = await PrivateSetup.inspectPrivateSetupRuntime({
      directory: NodePath.join(baseDir, "runtime/versions", state.activeVersion),
      uid: host.uid,
      artifact: active.metadata,
      entrySha256: await LegacyBootstrap.archiveExecutableSha256(active.archive),
    });
    privateSetupProvenance = {
      archiveDirectory: NodePath.join(
        baseDir,
        "runtime/jones-adoption",
        `private-${NodeCrypto.randomUUID()}`,
      ),
      preimage,
    };
    await PrivateSetup.assertPrivateSetupArchiveDestination(
      preimage,
      privateSetupProvenance.archiveDirectory,
      host.uid,
    );
  }
  const oldRuntime = NodePath.join(baseDir, "runtime", "versions", state.activeVersion, "t3");
  const launcherPath = NodePath.join(
    baseDir,
    "runtime",
    "versions",
    launcher.metadata.version,
    "t3",
  );
  const launchdLabel = input.launchdLabel ?? identity.launchdLabel;
  const unitPath =
    host.platform === "linux"
      ? NodePath.join(host.home, ".config/systemd/user", serviceUnit)
      : NodePath.join(host.home, "Library/LaunchAgents", `${launchdLabel}.plist`);
  if (
    (legacy || legacyMac || continuation) &&
    (!hash.test(input.serviceUnitSha256 ?? "") ||
      (await hashFile(unitPath)) !== input.serviceUnitSha256)
  )
    return refuse("Legacy base unit SHA-256 is not the bound approved preimage.");
  const unitText = await readText(unitPath);
  if (
    (legacy && (unitText.match(/^Environment=T3CODE_HOME=/gm) ?? []).length !== 1) ||
    bootServiceBaseDirOf(unitText) !== baseDir
  )
    return refuse("Existing service belongs to a different or unknown home.");
  let legacyLaunchd: AdoptionPlan["legacyLaunchd"];
  if (legacyMac) {
    const executable = input.retainedExecutable!;
    const stat = await NodeFSP.lstat(executable);
    const plistStat = await NodeFSP.lstat(unitPath);
    if (
      !NodePath.isAbsolute(executable) ||
      /[\r\n]/.test(executable) ||
      !executable.startsWith(`${host.home}/`) ||
      (await NodeFSP.realpath(executable)) !== executable ||
      (await NodeFSP.realpath(unitPath)) !== unitPath ||
      !stat.isFile() ||
      stat.uid !== host.uid ||
      (stat.mode & 0o022) !== 0 ||
      (stat.mode & 0o100) === 0 ||
      !plistStat.isFile() ||
      plistStat.uid !== host.uid ||
      (plistStat.mode & 0o022) !== 0 ||
      active.metadata.workflow !== ".github/workflows/artifact-cli-mac.yml"
    )
      return refuse(
        "Legacy LaunchAgent requires owned real paths and an exact Mac CLI active artifact.",
      );
    const plist = object(
      JSON.parse(
        await host.run({
          command: "/usr/bin/plutil",
          args: ["-convert", "json", "-o", "-", unitPath],
        }),
      ) as unknown,
    );
    const environment = object(plist.EnvironmentVariables);
    if (
      plist.Label !== launchdLabel ||
      plist.Program !== undefined ||
      JSON.stringify(plist.ProgramArguments) !== JSON.stringify([executable, "serve"]) ||
      environment.T3CODE_HOME !== baseDir ||
      (environment.T3_BOOT_SERVICE_UNIT !== undefined &&
        environment.T3_BOOT_SERVICE_UNIT !== `${launchdLabel}.plist`) ||
      (unitText.match(/<key>ProgramArguments<\/key>/g) ?? []).length !== 1 ||
      !Number.isSafeInteger(running.port) ||
      running.port! < 1 ||
      running.port! > 65535
    )
      return refuse("Legacy LaunchAgent label, home, direct-serve arguments or port differs.");
    const executableSha256 = await LegacyBootstrap.archiveExecutableSha256(active.archive);
    if ((await hashFile(executable)) !== executableSha256)
      return refuse("Running executable bytes differ from the authenticated active archive.");
    await assertLegacyLaunchdProcess(host, unitPath, launchdLabel, executable, running.processId);
    const archiveDirectory = NodePath.join(
      baseDir,
      "runtime/jones-adoption",
      `launchd-${input.serviceUnitSha256}`,
    );
    await assertLaunchdArchiveParent(archiveDirectory, host.uid);
    if (
      await NodeFSP.lstat(archiveDirectory).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return false;
        },
      )
    )
      return refuse("LaunchAgent recovery archive already exists; reconcile its prior effect.");
    legacyLaunchd = {
      label: launchdLabel,
      executable,
      executableSha256,
      port: running.port!,
      archiveDirectory,
      plistSha256: input.serviceUnitSha256!,
      plistMode: plistStat.mode & 0o777,
    };
  }
  let pointerPlan =
    input.launcherPointer === true
      ? launcherPointerBootstrapPlan(baseDir, launcher.metadata.version, unitText)
      : undefined;
  const renderedPlan = {
    baseDir,
    program: [pointerPlan?.program ?? launcherPath, "__service-launcher"],
    logPath: NodePath.join(baseDir, "userdata/logs/boot-service.log"),
    unitPath,
  };
  let servicePath = unitPath;
  let serviceContents: string;
  const snapshots = new Map<string, string>([[unitPath, unitText]]);
  const preservedMetadata = new Map<string, string>();
  let task:
    | {
        path: string;
        text: string;
        executable: string;
        environment: Record<string, string>;
        port: number;
        execStart: string;
        executableSha256: string;
      }
    | undefined;
  let archiveDirectory: string | undefined;
  if (legacy || continuation) {
    if (
      continuation &&
      previousAdoption?.attestation === "launcher-only" &&
      input.acceptUnattestedChildCapability !== true
    )
      return refuse("Launcher-only continuation requires explicit unattested-child acceptance.");
    const boundDropin = LegacyBootstrap.taskDropinBinding(input.taskDropin);
    const taskPath = NodePath.join(`${unitPath}.d`, boundDropin.name);
    const taskText = await readText(taskPath);
    if (LegacyBootstrap.bytesSha256(taskText) !== boundDropin.sha256)
      return refuse("Task drop-in hash differs from its approved preimage.");
    const parsed = LegacyBootstrap.parseTaskDropin(taskText, baseDir);
    if (running.port !== parsed.port)
      return refuse("Direct-serve runtime port does not match task drop-in mapping.");
    const mainPid = Number(
      (
        await host.run({
          command: "systemctl",
          args: ["--user", "show", serviceUnit, "--property=MainPID", "--value"],
        })
      ).trim(),
    );
    if (legacy && mainPid !== running.processId)
      return refuse("Direct-serve MainPID differs from native runtime PID.");
    const observedExecutable = legacy
      ? (await host.run({ command: "readlink", args: [`/proc/${mainPid}/exe`] })).trim()
      : parsed.executable;
    if (observedExecutable !== parsed.executable)
      return refuse("Running executable path differs from the bound task direct-serve path.");
    const expectedExecutable = await LegacyBootstrap.archiveExecutableSha256(active.archive);
    if ((await hashFile(parsed.executable)) !== expectedExecutable)
      return refuse("Running executable bytes differ from the authenticated active archive.");
    if (
      (await optionalText(
        NodePath.join(baseDir, "runtime/versions", state.activeVersion, ".jones-provenance.json"),
      )) !== undefined
    )
      return refuse(
        "PR239 active runtime layout rejects private provenance; preserve and reconcile that cache before bootstrap.",
      );
    task = { ...parsed, path: taskPath, text: taskText, executableSha256: expectedExecutable };
    snapshots.set(taskPath, taskText);
    if (continuation && object(previousAdoption!.archiveDigests).taskDropin !== boundDropin.sha256)
      return refuse("Continuation task drop-in is not the previously archived preimage.");
    if (legacy)
      archiveDirectory = NodePath.join(
        baseDir,
        "runtime/jones-adoption",
        `${LegacyBootstrap.bytesSha256(stateText).slice(0, 16)}-${launcher.metadata.version}`,
      );
    if (
      archiveDirectory !== undefined &&
      (await NodeFSP.lstat(archiveDirectory).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return false;
        },
      ))
    )
      return refuse(
        "Bootstrap recovery archive already exists; reconcile its prior effect before retry.",
      );
  }
  let dropinObservation: { paths: string; names: string[] } | undefined;
  if (host.platform === "linux") {
    const fragment = (
      await host.run({
        command: "systemctl",
        args: ["--user", "show", serviceUnit, "--property=FragmentPath", "--value"],
      })
    ).trim();
    if (fragment !== unitPath)
      return refuse("Effective unit fragment has a different or unknown owner.");
    const observedDropins = (
      await host.run({
        command: "systemctl",
        args: ["--user", "show", serviceUnit, "--property=DropInPaths", "--value"],
      })
    ).trim();
    const dropins = observedDropins === "" ? [] : observedDropins.split(/\s+/);
    const ownedDir = `${unitPath}.d`;
    const local = await NodeFSP.readdir(ownedDir).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
      return [] as string[];
    });
    dropinObservation = {
      paths: observedDropins,
      names: local.filter((n) => n.endsWith(".conf")).sort(),
    };
    const allDropins = Array.from(
      new Set([
        ...dropins,
        ...local.filter((n) => n.endsWith(".conf")).map((n) => NodePath.join(ownedDir, n)),
      ]),
    ).sort();
    servicePath = NodePath.join(ownedDir, "zzzz-jones-qualified-launcher.conf");
    const preserveNames = input.preserveDropin ?? [];
    if (
      new Set(preserveNames).size !== preserveNames.length ||
      preserveNames.some((name) => !/^[A-Za-z0-9_.-]+\.conf$/.test(name) || name.startsWith("."))
    )
      return refuse("Preserved drop-in names must be unique plain filenames.");
    let unownedOverride = false;
    for (const file of allDropins) {
      if (NodePath.dirname(file) !== ownedDir)
        return refuse("Effective drop-in is outside the selected user unit directory.");
      if (preserveNames.includes(NodePath.basename(file))) {
        if (
          (!legacy && !continuation) ||
          file === servicePath ||
          file === task?.path ||
          NodePath.basename(file).localeCompare(NodePath.basename(task!.path), "en") >= 0
        )
          return refuse(
            "Only earlier credential drop-ins may be preserved by metadata in bound legacy mode.",
          );
        preservedMetadata.set(file, await LegacyBootstrap.fileMetadata(file));
        continue;
      }
      if ((legacy || continuation) && file !== task?.path && file !== servicePath)
        return refuse(
          "Legacy bootstrap has an unbound drop-in; declare its metadata-only preservation.",
        );
      const text = await readText(file);
      snapshots.set(file, text);
      if (
        /^\s*ExecStart\s*=/m.test(text) &&
        !(file === servicePath && text.startsWith(`${marker}\n`)) &&
        file !== task?.path
      )
        unownedOverride = true;
      if (
        NodePath.basename(file).localeCompare(NodePath.basename(servicePath), "en") >= 0 &&
        file !== servicePath
      )
        return refuse(
          "A drop-in sorts after the proposed launcher override; precedence is unknown.",
        );
    }
    if (preserveNames.some((name) => !allDropins.includes(NodePath.join(ownedDir, name))))
      return refuse("A declared preserved drop-in is missing.");
    const oldLauncher = previousAdoption?.launcherVersion;
    const ownedEntry = [
      oldRuntime,
      ...(typeof oldLauncher === "string"
        ? [NodePath.join(baseDir, "runtime/versions", oldLauncher, "t3")]
        : []),
    ];
    const currentExec = /^ExecStart=(.*)$/m.exec(unitText)?.[1];
    if (
      !legacy &&
      (currentExec === undefined ||
        !ownedEntry.some(
          (entry) =>
            currentExec === entry ||
            currentExec === `${entry} __service-launcher` ||
            currentExec === `"${entry}" __service-launcher`,
        ))
    )
      unownedOverride = true;
    if (unownedOverride && input.supersedeExecstart !== true)
      return refuse(
        "Unowned ExecStart override; approve --supersede-execstart to add a higher-priority drop-in.",
      );
    const existing = await optionalText(servicePath);
    if (existing !== undefined && !existing.startsWith(`${marker}\n`))
      return refuse("Proposed drop-in path is occupied by an unowned file.");
    serviceContents = `${marker}\n[Service]\nExecStart=\n${renderBootServiceUnit(
      renderedPlan,
      identity,
    )
      .split("\n")
      .find((line) => line.startsWith("ExecStart="))}\n${
      task === undefined
        ? ""
        : Object.entries(task.environment)
            .sort(([a], [b]) => a.localeCompare(b, "en"))
            .map(([key, value]) => `Environment=${key}=${value}\n`)
            .join("")
    }`;
  } else {
    const program = /<key>ProgramArguments<\/key>\s*<array>[\s\S]*?<\/array>/;
    const existingProgram = program.exec(unitText)?.[0];
    if (
      existingProgram === undefined ||
      (!legacyMac && !existingProgram.includes(oldRuntime) && input.supersedeExecstart !== true)
    )
      return refuse(
        "Launch agent ProgramArguments has an unknown owner; approve explicit supersession.",
      );
    const rendered = renderBootServicePlist(
      renderedPlan,
      { homeDir: host.home, environmentPath: host.environmentPath },
      identity,
    );
    serviceContents = unitText.replace(program, program.exec(rendered)![0]);
  }
  const launcherPointerPreviousService = JSON.stringify({
    path: servicePath,
    existed: snapshots.has(servicePath),
    contents: snapshots.get(servicePath) ?? null,
    unitPath,
    unitContents: unitText,
  });
  if (pointerPlan !== undefined) {
    pointerPlan = launcherPointerBootstrapPlan(
      baseDir,
      launcher.metadata.version,
      launcherPointerPreviousService,
    );
    const existingPointer = await readLauncherPointer(baseDir);
    if (
      existingPointer !== undefined &&
      (existingPointer.currentVersion !== pointerPlan.currentVersion ||
        existingPointer.pendingVersion !== undefined ||
        existingPointer.previousServiceSha256 !== pointerPlan.previousServiceSha256)
    )
      return refuse(
        "Launcher pointer already exists; reconcile its prior bootstrap before re-adoption.",
      );
  }
  const commands =
    host.platform === "linux"
      ? [
          { command: "systemctl", args: ["--user", "stop", serviceUnit] },
          { command: "systemctl", args: ["--user", "daemon-reload"] },
          { command: "systemctl", args: ["--user", "restart", serviceUnit] },
        ]
      : [
          {
            command: "launchctl",
            args: ["bootout", "--wait", `gui/${host.uid}/${launchdLabel}`],
          },
          { command: "launchctl", args: ["bootstrap", `gui/${host.uid}`, unitPath] },
        ];
  const plan: AdoptionPlan = {
    baseDir,
    environmentId,
    activeVersion: state.activeVersion,
    launcherVersion: launcher.metadata.version,
    servicePath,
    serviceContents,
    ...(pointerPlan === undefined ? {} : { launcherPointer: pointerPlan }),
    commands,
    serviceUnit,
    attestation: legacy || continuation || unattestedPrivateSetup ? "launcher-only" : "child",
    ...(privateSetupProvenance === undefined ? {} : { privateSetupProvenance }),
    ...(legacyLaunchd === undefined
      ? {}
      : {
          legacyLaunchd,
          recovery: [
            `Obtain separate recovery approval for gui/${host.uid}/${launchdLabel} and ${baseDir}; an unknown effect requires inspection before retry.`,
            `Compare current plist bytes with this plan and the pending/applied receipt; stop only this exact LaunchAgent.`,
            `Restore exact ${NodePath.join(legacyLaunchd.archiveDirectory, "launch-agent.plist")} to ${unitPath} with original mode ${legacyLaunchd.plistMode.toString(8)} only after verifying the archive SHA-256 ${legacyLaunchd.plistSha256}.`,
            `Run launchctl bootstrap gui/${host.uid} ${unitPath}; verify the retained executable, child version, port and environment. Preserve the adoption receipt and enrolled runtimes for reconciliation.`,
            "Native service state is unchanged by adoption; undo any separately approved state reconciliation only under its own compare-and-swap recovery.",
          ],
        }),
    ...(archiveDirectory === undefined
      ? {}
      : {
          archiveDirectory,
          recovery: [
            `Review a separate recovery approval for ${serviceUnit}, ${baseDir} and the archived preimages.`,
            `Compare the current owned drop-in and native state against this adoption receipt before restoring anything.`,
            `Overwrite only ${servicePath} with [Service], ExecStart= and the archived ${task!.execStart}; preserve all original drop-ins.`,
            `Compare native protocol-4 state, then restore exact bytes from ${NodePath.join(archiveDirectory, "service-state.task-handoff.json")}.`,
            `Reload the user manager and restart ${serviceUnit}; verify the retained direct-serve version, port and environment.`,
          ],
        }),
    effects: [
      ...(legacyLaunchd === undefined
        ? []
        : [
            `Retain ${legacyLaunchd.executable}, SHA-256 ${legacyLaunchd.executableSha256}, port ${legacyLaunchd.port}; preserve the legacy label ${launchdLabel}.`,
            `Archive exact plist preimage under ${legacyLaunchd.archiveDirectory} before stop; leave native service state unchanged.`,
          ]),
      ...(legacy
        ? [
            `Preserve credential drop-ins by metadata only: ${(input.preserveDropin ?? []).join(", ")}; contents are never opened.`,
            `Retain database backup directories: ${retainedBackups.join(", ") || "none"}. Compare candidate pending migration IDs before stopping and after restart; do not run migrations.`,
            "Read back qualified launcher evidence; retained server Install is unattested unless its own capability receipt is observed.",
          ]
        : []),
      `Write ${NodePath.join(baseDir, "runtime", ADOPTION_RECEIPT)} before enrollment or stopping; an incomplete result prevents retry.`,
      ...(privateSetupProvenance === undefined
        ? []
        : [
            `Preserve exact private setup provenance by same-filesystem rename under ${privateSetupProvenance.archiveDirectory} before qualification and stop; retained child Install remains unattested.`,
          ]),
      ...[active, launcher].map(
        (a) =>
          `Enroll ${NodePath.join(baseDir, "runtime/versions", a.metadata.version)} from Actions ${a.metadata.runId}/${a.metadata.runAttempt}, source ${a.metadata.source}, archive SHA-256 ${a.metadata.sha256}; preserve occupied payloads and append a qualified receipt only after exact comparison.`,
      ),
      `Stop ${host.platform === "linux" ? serviceUnit : launchdLabel}; preserve database, environment ID, configuration and service-state activeVersion ${state.activeVersion}.`,
      ...(legacy
        ? [
            `Archive exact handoff and task drop-in bytes exclusively under ${archiveDirectory}, sync and read back their SHA-256 digests, then compare-and-replace only service-state.json with protocol 4 and activeVersion ${state.activeVersion}.`,
          ]
        : []),
      ...(pointerPlan === undefined
        ? []
        : [
            `Bootstrap immutable launcher pointer ${pointerPlan.program}; retain the exact prior service definition and read back both hashes.`,
          ]),
      `Write ${servicePath}:\n${serviceContents}`,
      ...commands.slice(1).map((c) => `Run ${c.command} ${c.args.join(" ")}.`),
      unattestedPrivateSetup
        ? "Read back the live qualified launcher, retained version/home/environment and absent child capability receipt; child Install remains unattested."
        : legacy || continuation
          ? "Read back launcher protocols, new child PID, retained version/home/port/environment and launcher-only attestation; Install remains unattested unless the child receipt exists."
          : "Read back the new launcher service, unchanged native identity/version, and owner-only capability.install receipt; no deletion or sudo.",
    ],
  };
  return {
    plan,
    launcherPointerPreviousService,
    stateText,
    active,
    launcher,
    snapshots,
    dbPath,
    databaseIdentity: `${db.dev}:${db.ino}`,
    previousAdoptionText,
    previousProcessId: running.processId,
    dropinObservation,
    preservedMetadata,
    task,
    legacy,
    continuation,
    archiveDirectory,
    unattestedPrivateSetup,
    privateSetupProvenance,
  };
}
export async function planHostAdoption(
  input: AdoptInput,
  host: AdoptionHost,
): Promise<AdoptionPlan> {
  return (await inspectAdoption(input, host)).plan;
}
export async function durableReplace(file: string, contents: string): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.write-${NodeCrypto.randomUUID()}`;
  const fd = await NodeFSP.open(temporary, "wx", 0o600);
  try {
    await fd.writeFile(contents);
    await fd.sync();
  } finally {
    await fd.close();
  }
  try {
    await NodeFSP.rename(temporary, file);
    const directory = await NodeFSP.open(NodePath.dirname(file), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await NodeFSP.rm(temporary, { force: true });
  }
}
async function archiveBootstrapPreimages(
  directory: string,
  files: ReadonlyArray<{ name: string; text: string }>,
): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(directory), { recursive: true, mode: 0o700 });
  await NodeFSP.mkdir(directory, { mode: 0o700 });
  for (const file of files) {
    const destination = NodePath.join(directory, file.name);
    const descriptor = await NodeFSP.open(destination, "wx", 0o600);
    try {
      await descriptor.writeFile(file.text);
      await descriptor.sync();
    } finally {
      await descriptor.close();
    }
    if ((await hashFile(destination)) !== LegacyBootstrap.bytesSha256(file.text))
      return refuse("Recovery archive readback differs; reconcile before retry.");
  }
  for (const target of [directory, NodePath.dirname(directory)]) {
    const descriptor = await NodeFSP.open(target, "r");
    try {
      await descriptor.sync();
    } finally {
      await descriptor.close();
    }
  }
}
async function compareAndReplace(
  file: string,
  expected: string,
  replacement: string,
): Promise<void> {
  if ((await readText(file)) !== expected)
    return refuse("Bootstrap preimage changed before native-state replacement.");
  await durableReplace(file, replacement);
  if ((await readText(file)) !== replacement)
    return refuse("Native bootstrap state readback differs; effect requires reconciliation.");
}
export async function adoptHost(
  input: AdoptInput,
  host: AdoptionHost,
): Promise<{ readonly state: "dry-run" | "adopted"; readonly plan: AdoptionPlan }> {
  if (input.dryRun === true) return { state: "dry-run", plan: await planHostAdoption(input, host) };
  return withQualifiedRuntimeLock(input.baseDir, "qualified-runtime-lock", async () => {
    const inspected = await inspectAdoption(input, host);
    const { plan } = inspected;
    const serviceUnit = plan.serviceUnit ?? "jones-code.service";
    const receiptPath = NodePath.join(plan.baseDir, "runtime", ADOPTION_RECEIPT);
    let privateSetupArchived = false;
    let privateSetupEnrolled = false;
    let privateSetupReceipt: QualifiedRuntimeReceipt | undefined;
    const assertUnchanged = async (afterStop = false) => {
      if (inspected.privateSetupProvenance !== undefined) {
        await PrivateSetup.assertPrivateSetupRuntime(
          inspected.privateSetupProvenance.preimage,
          host.uid,
          privateSetupArchived ? inspected.privateSetupProvenance.archiveDirectory : undefined,
          privateSetupEnrolled,
        );
        if (!privateSetupArchived)
          await PrivateSetup.assertPrivateSetupArchiveDestination(
            inspected.privateSetupProvenance.preimage,
            inspected.privateSetupProvenance.archiveDirectory,
            host.uid,
          );
        if (privateSetupEnrolled) {
          const receipt = await readQualifiedRuntimeReceipt(plan.baseDir, plan.activeVersion, {
            platform: host.platform,
            architecture: host.architecture,
          });
          if (JSON.stringify(receipt) !== JSON.stringify(privateSetupReceipt))
            return refuse("Private setup qualified receipt changed before adoption stop.");
        }
        if (!afterStop) {
          const running = await host.readback(plan);
          if (
            running.processId !== inspected.previousProcessId ||
            !running.serviceManaged ||
            running.serverVersion !== plan.activeVersion ||
            running.environmentId !== plan.environmentId
          )
            return refuse("Private setup child identity changed before adoption stop.");
        }
        if (
          (await optionalText(
            NodePath.join(plan.baseDir, "runtime", UPDATE_CAPABILITY_RECEIPT),
          )) !== undefined
        )
          return refuse("The pre-publisher child has an unexpected capability receipt.");
      }
      if (
        (await readText(NodePath.join(plan.baseDir, "runtime", SERVICE_STATE_FILE))) !==
          inspected.stateText ||
        (await readText(NodePath.join(plan.baseDir, "userdata/environment-id"))).trim() !==
          plan.environmentId
      )
        return refuse("Native state changed after planning.");
      const db = await NodeFSP.lstat(inspected.dbPath);
      if (`${db.dev}:${db.ino}` !== inspected.databaseIdentity)
        return refuse("Native database identity changed.");
      if (plan.legacyLaunchd !== undefined) {
        const bound = plan.legacyLaunchd;
        const executable = await NodeFSP.lstat(bound.executable);
        const plist = await NodeFSP.lstat(plan.servicePath);
        if (
          (await NodeFSP.realpath(bound.executable)) !== bound.executable ||
          (await NodeFSP.realpath(plan.servicePath)) !== plan.servicePath ||
          !executable.isFile() ||
          executable.uid !== host.uid ||
          (executable.mode & 0o022) !== 0 ||
          (executable.mode & 0o100) === 0 ||
          plist.uid !== host.uid ||
          (plist.mode & 0o777) !== bound.plistMode ||
          (await hashFile(bound.executable)) !== bound.executableSha256
        )
          return refuse("Legacy LaunchAgent preimage or executable changed after planning.");
        if (!afterStop) {
          const live = await host.readback(plan);
          if (
            live.processId !== inspected.previousProcessId ||
            live.serviceManaged ||
            live.serverVersion !== plan.activeVersion ||
            live.environmentId !== plan.environmentId ||
            live.port !== bound.port
          )
            return refuse("Legacy LaunchAgent child identity changed before stop.");
          await assertLegacyLaunchdProcess(
            host,
            plan.servicePath,
            bound.label,
            bound.executable,
            live.processId,
          );
        }
      }
      if (inspected.legacy) {
        await LegacyBootstrap.assertNoBootstrapHazards(plan.baseDir, host.uid);
        if ((await hashFile(inspected.task!.executable)) !== inspected.task!.executableSha256)
          return refuse("Bound running executable changed after planning.");
      }
      for (const [file, metadata] of inspected.preservedMetadata)
        if ((await LegacyBootstrap.fileMetadata(file)) !== metadata)
          return refuse("Preserved credential drop-in metadata changed after planning.");
      for (const [file, text] of inspected.snapshots)
        if ((await readText(file)) !== text)
          return refuse("Service definition changed after planning.");
      if (inspected.dropinObservation !== undefined) {
        const paths = (
          await host.run({
            command: "systemctl",
            args: ["--user", "show", serviceUnit, "--property=DropInPaths", "--value"],
          })
        ).trim();
        const names = await NodeFSP.readdir(
          `${NodePath.join(host.home, ".config/systemd/user", serviceUnit)}.d`,
        ).catch((e: NodeJS.ErrnoException) => {
          if (e.code !== "ENOENT") throw e;
          return [] as string[];
        });
        if (
          paths !== inspected.dropinObservation.paths ||
          JSON.stringify(names.filter((n) => n.endsWith(".conf")).sort()) !==
            JSON.stringify(inspected.dropinObservation.names)
        )
          return refuse("Service drop-in set changed after planning.");
      }
    };
    await assertUnchanged();
    await durableReplace(
      receiptPath,
      `${JSON.stringify({ schema: 1, status: "pending", ...plan })}\n`,
    );
    const scratch = await NodeFSP.mkdtemp(
      NodePath.join(plan.baseDir, "runtime", ".jones-adoption-"),
    );
    try {
      for (const [index, artifact] of [inspected.active, inspected.launcher].entries()) {
        const payload = NodePath.join(scratch, String(index));
        await NodeFSP.mkdir(payload, { mode: 0o700 });
        if (isDesktopMacWorkflow(artifact.metadata.workflow)) {
          const staged = {
            candidate: {
              platform: "darwin",
              architecture: "arm64",
              source: artifact.metadata.source,
              tree: artifact.metadata.tree,
              workflow: artifact.metadata.workflow,
            },
            receipt: { version: artifact.metadata.version },
            payloadPath: artifact.archive,
          } as JonesStagedArtifact;
          await extractQualifiedDarwinRuntime({
            artifact: staged,
            destination: payload,
            baseDir: plan.baseDir,
            run: async (c) => ({ code: 0, stdout: await host.run(c) }),
          });
        } else await extractQualifiedLinuxArchive(artifact.archive, payload);
        await verifyAdoptionArtifact(artifact.directory, artifact.metadata.source, host);
        if (artifact === inspected.active && inspected.privateSetupProvenance !== undefined) {
          await PrivateSetup.projectAuthenticatedPrivateSetupPayload({
            preimage: inspected.privateSetupProvenance.preimage,
            payloadDirectory: payload,
            uid: host.uid,
            artifact: artifact.metadata,
          });
        }
        const enrolled = await enrollQualifiedRuntime({
          baseDir: plan.baseDir,
          artifact: { ...artifact.artifact, payloadDirectory: payload },
          host: { platform: host.platform, architecture: host.architecture },
          ...(artifact !== inspected.active || inspected.privateSetupProvenance === undefined
            ? {}
            : {
                prepareExistingRuntime: async (directory: string) => {
                  if (directory !== inspected.privateSetupProvenance!.preimage.directory)
                    return refuse(
                      "Private setup archive target differs from the selected runtime.",
                    );
                  await assertUnchanged();
                  await PrivateSetup.archivePrivateSetupProvenance(
                    inspected.privateSetupProvenance!.preimage,
                    inspected.privateSetupProvenance!.archiveDirectory,
                    host.uid,
                  );
                  privateSetupArchived = true;
                },
              }),
          validate: async (entry) => {
            const output = await host.run({ command: entry, args: ["--version"] });
            if (/\bv(\S+)\s*$/.exec(output)?.[1] !== artifact.metadata.version)
              return refuse("Verified executable reported a different version.");
            const preflight = object(
              JSON.parse(
                await host.run({
                  command: entry,
                  args: [
                    "__service-preflight",
                    "--database-path",
                    inspected.dbPath,
                    "--launcher-protocol",
                    String(SERVICE_LAUNCHER_PROTOCOL),
                  ],
                }),
              ) as unknown,
            );
            if (
              preflight.status !== "ready" ||
              preflight.version !== artifact.metadata.version ||
              preflight.launcherProtocol !== SERVICE_LAUNCHER_PROTOCOL ||
              preflight.startupGateProtocol !== 1
            )
              return refuse("The runtime cannot provide the qualified launcher/startup protocol.");
          },
        });
        if (artifact === inspected.active && inspected.privateSetupProvenance !== undefined) {
          privateSetupEnrolled = true;
          privateSetupReceipt = enrolled;
        }
      }
      const migrationPreflight = async () =>
        LegacyBootstrap.readPreflightMigrationPlan(
          await host.run({
            command: NodePath.join(plan.baseDir, "runtime/versions", plan.launcherVersion, "t3"),
            args: [
              "__service-preflight",
              "--database-path",
              inspected.dbPath,
              "--launcher-protocol",
              String(SERVICE_LAUNCHER_PROTOCOL),
            ],
          }),
          plan.launcherVersion,
        );
      const pendingMigrationPlan =
        inspected.legacy || plan.legacyLaunchd !== undefined
          ? await migrationPreflight()
          : undefined;
      if (plan.legacyLaunchd !== undefined) {
        await assertLaunchdArchiveParent(plan.legacyLaunchd.archiveDirectory, host.uid);
        await archiveBootstrapPreimages(plan.legacyLaunchd.archiveDirectory, [
          { name: "launch-agent.plist", text: inspected.snapshots.get(plan.servicePath)! },
        ]);
      }
      await assertUnchanged();
      await host.run(plan.commands[0]!);
      await assertUnchanged(true);
      if (inspected.legacy) {
        await archiveBootstrapPreimages(inspected.archiveDirectory!, [
          { name: "service-state.task-handoff.json", text: inspected.stateText },
          { name: "task-dropin.conf", text: inspected.task!.text },
        ]);
        await compareAndReplace(
          NodePath.join(plan.baseDir, "runtime", SERVICE_STATE_FILE),
          inspected.stateText,
          `${JSON.stringify({ protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: plan.activeVersion })}\n`,
        );
      }
      if (plan.launcherPointer !== undefined) {
        const pointer = await bootstrapLauncherPointer(
          plan.baseDir,
          plan.launcherVersion,
          inspected.launcherPointerPreviousService,
        );
        if (
          pointer.shimSha256 !== plan.launcherPointer.shimSha256 ||
          pointer.previousServiceSha256 !== plan.launcherPointer.previousServiceSha256
        )
          return refuse(
            "Launcher pointer bootstrap readback differs; effect requires reconciliation.",
          );
      }
      await durableReplace(plan.servicePath, plan.serviceContents);
      for (const command of plan.commands.slice(1)) await host.run(command);
      await readQualifiedRuntimeReceipt(plan.baseDir, plan.activeVersion, {
        platform: host.platform,
        architecture: host.architecture,
      });
      await readQualifiedRuntimeReceipt(plan.baseDir, plan.launcherVersion, {
        platform: host.platform,
        architecture: host.architecture,
      });
      if ((await readText(plan.servicePath)) !== plan.serviceContents)
        return refuse("Service definition readback differs; effect requires reconciliation.");
      if (
        parseServiceState(
          await readText(NodePath.join(plan.baseDir, "runtime", SERVICE_STATE_FILE)),
        )?.activeVersion !== plan.activeVersion
      )
        return refuse("Active version changed during adoption; effect requires reconciliation.");
      const attempts = host.readbackAttempts ?? 120;
      let observed: Awaited<ReturnType<AdoptionHost["readback"]>> | undefined;
      let attestation: "child" | "launcher-only" = "child";
      for (let attempt = 0; attempt < attempts; attempt++) {
        try {
          const live = await host.readback(plan);
          if (
            live.processId === inspected.previousProcessId ||
            !live.serviceManaged ||
            live.serverVersion !== plan.activeVersion ||
            live.environmentId !== plan.environmentId ||
            (inspected.task !== undefined && live.port !== inspected.task.port) ||
            (plan.legacyLaunchd !== undefined && live.port !== plan.legacyLaunchd.port)
          )
            throw new Error("Native child startup identity has not settled.");
          const capabilityText = await optionalText(
            NodePath.join(plan.baseDir, "runtime", UPDATE_CAPABILITY_RECEIPT),
            host.uid,
          );
          if (capabilityText !== undefined) {
            if (inspected.unattestedPrivateSetup)
              throw new Error("The pre-publisher child has an unexpected capability receipt.");
            const capability = object(JSON.parse(capabilityText) as unknown);
            if (
              capability.schema !== 1 ||
              capability.baseDir !== plan.baseDir ||
              capability.environmentId !== plan.environmentId ||
              capability.currentVersion !== plan.activeVersion ||
              capability.processId !== live.processId ||
              capability.qualifiedLauncher !== true ||
              object(capability.capability).install !== true
            )
              throw new Error("Child capability receipt is stale or unqualified.");
            attestation = "child";
          } else {
            if (
              (!inspected.legacy && !inspected.continuation && !inspected.unattestedPrivateSetup) ||
              input.acceptUnattestedChildCapability !== true
            )
              throw new Error("Child capability receipt is unavailable.");
            const launcherPid = Number(
              (
                await host.run({
                  command: "systemctl",
                  args: ["--user", "show", serviceUnit, "--property=MainPID", "--value"],
                })
              ).trim(),
            );
            const launcher = await readLauncherCapabilityReceipt(
              plan.baseDir,
              {
                launcherVersion: plan.launcherVersion,
                launcherPid,
                childVersion: plan.activeVersion,
                childPid: live.processId,
              },
              host.launcherProcessGuard,
            );
            if (launcher === undefined)
              throw new Error("Launcher capability receipt is unavailable or stale.");
            attestation = "launcher-only";
          }
          observed = live;
          break;
        } catch {
          // Read-only startup observations can be retried; service effects are never replayed.
        }
        if (attempt + 1 < attempts) await NodeTimersPromises.setTimeout(250);
      }
      if (observed === undefined)
        return refuse(
          inspected.legacy || inspected.continuation || inspected.unattestedPrivateSetup
            ? "New runtime or required child/launcher capability readback is unavailable or stale; effect requires reconciliation."
            : "New runtime or observed capability.install readback is unavailable or stale; effect requires reconciliation.",
        );
      if (
        pendingMigrationPlan !== undefined &&
        JSON.stringify(await migrationPreflight()) !== JSON.stringify(pendingMigrationPlan)
      )
        return refuse(
          "Pending migration IDs changed during adoption; no migration effects were authorized.",
        );
      for (const [file, metadata] of inspected.preservedMetadata)
        if ((await LegacyBootstrap.fileMetadata(file)) !== metadata)
          return refuse("Preserved credential drop-in metadata changed during activation.");
      for (const [file, text] of inspected.snapshots)
        if (file !== plan.servicePath && (await readText(file)) !== text)
          return refuse("Original service preimage changed during activation.");
      const database = await NodeFSP.lstat(inspected.dbPath);
      if (
        `${database.dev}:${database.ino}` !== inspected.databaseIdentity ||
        (await readText(NodePath.join(plan.baseDir, "userdata/environment-id"))).trim() !==
          plan.environmentId
      )
        return refuse("Native database or environment identity changed during activation.");
      const expectedProgram =
        plan.launcherPointer?.program ??
        NodePath.join(plan.baseDir, "runtime/versions", plan.launcherVersion, "t3");
      if (plan.launcherPointer !== undefined) {
        const pointer = await readLauncherPointer(plan.baseDir);
        if (
          pointer?.currentVersion !== plan.launcherVersion ||
          pointer.shimSha256 !== plan.launcherPointer.shimSha256 ||
          pointer.previousServiceSha256 !== plan.launcherPointer.previousServiceSha256
        )
          return refuse(
            "Launcher pointer changed during activation; effect requires reconciliation.",
          );
      }
      if (host.platform === "linux") {
        await host.run({
          command: "systemctl",
          args: ["--user", "is-active", serviceUnit],
        });
        const executable = await host.run({
          command: "systemctl",
          args: ["--user", "show", serviceUnit, "--property=ExecStart", "--value"],
        });
        if (!executable.includes(expectedProgram))
          return refuse("Effective launcher readback differs.");
      } else {
        const executable = await host.run({
          command: "launchctl",
          args: ["print", `gui/${host.uid}/${plan.legacyLaunchd?.label ?? identity.launchdLabel}`],
        });
        if (
          !executable.includes(expectedProgram) ||
          (plan.legacyLaunchd !== undefined &&
            (launchdValue(executable, "path") !== plan.servicePath ||
              launchdValue(executable, "program") !== expectedProgram ||
              !/^[1-9]\d*$/.test(launchdValue(executable, "pid")) ||
              Number(launchdValue(executable, "pid")) === observed.processId))
        )
          return refuse("Effective launcher readback differs.");
      }
      if (inspected.privateSetupProvenance !== undefined)
        await PrivateSetup.assertPrivateSetupRuntime(
          inspected.privateSetupProvenance.preimage,
          host.uid,
          inspected.privateSetupProvenance.archiveDirectory,
          true,
        );
      await durableReplace(
        receiptPath,
        `${JSON.stringify({
          schema: 1,
          status: "applied",
          ...plan,
          attestation,
          ...(attestation === "child"
            ? { capability: { install: true } }
            : { childCapability: "unattested" }),
          processId: observed.processId,
          ...(plan.legacyLaunchd === undefined ? {} : { pendingMigrationPlan }),
          ...(inspected.privateSetupProvenance === undefined
            ? {}
            : {
                privateSetupProvenance: { ...inspected.privateSetupProvenance, state: "archived" },
                attestationBasis: "pre-publisher-child",
              }),
          ...(inspected.legacy
            ? {
                archiveDigests: {
                  handoff: LegacyBootstrap.bytesSha256(inspected.stateText),
                  taskDropin: LegacyBootstrap.bytesSha256(inspected.task!.text),
                },
                pendingMigrationPlan,
              }
            : inspected.continuation
              ? {
                  archiveDigests: object(JSON.parse(inspected.previousAdoptionText!) as unknown)
                    .archiveDigests,
                }
              : {}),
        })}\n`,
      );
      return { state: "adopted", plan: { ...plan, attestation } };
    } finally {
      await NodeFSP.rm(scratch, { recursive: true, force: true });
    }
  });
}
