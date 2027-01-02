// oxlint-disable effecttsgo/node-builtin-import -- server code uses Node built-ins directly
// Moves a Mac service host from ad-hoc builds to the Developer ID signed build, and its launcher
// onto whichever build is active. Everything here reads, except writing the one-time approval.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  BOOT_SERVICE_LAUNCHD_LABEL,
  bootServiceBaseDirOf,
  bootServiceProgramOf,
  UPSTREAM_BOOT_SERVICE_IDENTITY,
  type BootServiceIdentity,
} from "../../cloud/bootService.ts";
import { parseServiceState, SERVICE_STATE_FILE } from "../../cloud/serviceProtocol.ts";
import { serviceLauncherDir } from "../../serviceLauncher.ts";
import {
  readRunningLauncherCapability,
  type LauncherCapabilityProcessGuard,
} from "../cloud/launcherCapability.ts";
import { isSignedMacWorkflow, verifySignedMacApp } from "../cloud/macBuild.ts";
import {
  currentQualifiedRuntimeBinding,
  decodeStagedQualifiedRuntime,
  qualifiedRuntimeSelectionPath,
  readQualifiedRuntimeReceiptSummary,
  type QualifiedRuntimeBinding,
} from "../cloud/qualifiedRuntime.ts";
import {
  approveSignedMacMove,
  readSignedMacMove,
  type SignedMacMove,
  type SignedMacMoveState,
} from "../cloud/signedMacMove.ts";
import { JONES_BOOT_SERVICE_IDENTITY } from "./identity.ts";

const MAC_APP = "Jones Code.app";

export interface SignedBuildHost {
  readonly platform: string;
  readonly architecture: string;
  readonly home: string;
  /** The version of the CLI running this command. */
  readonly cliVersion: string;
  /** Rejects when the command fails. */
  readonly run: (command: string, args: ReadonlyArray<string>) => Promise<unknown>;
  readonly processGuard?: LauncherCapabilityProcessGuard;
}

type MacBuild = "signed" | "ad-hoc";

export interface SignedBuildReport {
  readonly baseDir: string;
  readonly activeVersion: string;
  readonly activeSource: string;
  readonly activeBuild: MacBuild;
  /** Present for a signed build: whether the installed app still satisfies its signature. */
  readonly signature?: "valid" | "invalid";
  readonly launcher:
    | {
        readonly version: string;
        readonly processId: number;
        readonly build: MacBuild | "unknown";
        readonly acceptsSignedBuild: boolean;
      }
    | "unavailable";
  readonly service:
    | {
        readonly label: string;
        readonly program: string;
        /** Whether the next start of the service opens the active build. */
        readonly startsActiveBuild: boolean;
      }
    | "missing"
    | "ambiguous";
  readonly updatePending: boolean;
  readonly approval: SignedMacMoveState["state"];
  readonly approvedSource?: string;
  readonly next: string;
}

const refuse = (message: string): never => {
  throw new Error(message);
};

interface Inspection {
  readonly binding: QualifiedRuntimeBinding;
  readonly report: SignedBuildReport;
  readonly identity?: BootServiceIdentity;
}

async function findService(baseDir: string, home: string) {
  const found: Array<{ readonly identity: BootServiceIdentity; readonly program: string }> = [];
  for (const identity of [UPSTREAM_BOOT_SERVICE_IDENTITY, JONES_BOOT_SERVICE_IDENTITY]) {
    const plist = NodePath.join(home, "Library", "LaunchAgents", `${identity.launchdLabel}.plist`);
    const text = await NodeFSP.readFile(plist, "utf8").catch((cause: NodeJS.ErrnoException) => {
      if (cause.code === "ENOENT") return undefined;
      throw cause;
    });
    const owner = text === undefined ? undefined : bootServiceBaseDirOf(text);
    if (text === undefined || owner === undefined) continue;
    if ((await NodeFSP.realpath(owner).catch(() => owner)) !== baseDir) continue;
    found.push({ identity, program: bootServiceProgramOf(text) ?? "unknown" });
  }
  return found;
}

/** The launch agent's program is a copy of `t3` whose linked app decides which build it opens. */
async function startsVersion(baseDir: string, program: string, version: string): Promise<boolean> {
  const runtime = NodePath.join(baseDir, "runtime", "versions", version);
  const resolve = (path: string) => NodeFSP.realpath(path).catch(() => undefined);
  const directory = await resolve(NodePath.dirname(program));
  if (directory === undefined) return false;
  if (directory === runtime) return true;
  return (
    directory === serviceLauncherDir(baseDir) &&
    (await resolve(NodePath.join(directory, MAC_APP))) === NodePath.join(runtime, MAC_APP)
  );
}

function nextStep(report: Omit<SignedBuildReport, "next">): string {
  if (report.updatePending) return "An update is running. Wait for it to finish, then check again.";
  if (report.signature === "invalid")
    return "Stop. The installed app does not satisfy its signature. Do not restart the service.";
  if (report.launcher === "unavailable")
    return "The launcher has not reported itself. Check that the service is running.";
  const launcherIsCurrent = report.launcher.version === report.activeVersion;
  if (report.activeBuild === "signed")
    return launcherIsCurrent
      ? "Nothing. The server and its launcher both run the signed build."
      : "Restart the launcher, so that it also runs the signed build.";
  if (!report.launcher.acceptsSignedBuild)
    return "Restart the launcher first. The running one is too old to accept the signed build.";
  return report.approval === "valid"
    ? "Check, download and install the approved source before the approval runs out."
    : "Approve one source for the move.";
}

async function inspect(baseDir: string, host: SignedBuildHost): Promise<Inspection> {
  if (host.platform !== "darwin" || host.architecture !== "arm64")
    return refuse("The signed build is only for Apple silicon Macs.");
  if (!NodePath.isAbsolute(baseDir) || (await NodeFSP.realpath(baseDir)) !== baseDir)
    return refuse("--base-dir must be a real absolute path.");
  const state = parseServiceState(
    await NodeFSP.readFile(NodePath.join(baseDir, "runtime", SERVICE_STATE_FILE), "utf8"),
  );
  if (state === undefined) return refuse("This home has no readable service state.");
  const binding = await currentQualifiedRuntimeBinding(
    baseDir,
    state.activeVersion,
    { platform: host.platform, architecture: host.architecture },
    { mode: "receipt", retainVerification: false },
  );
  const build = async (version: string): Promise<MacBuild> =>
    isSignedMacWorkflow((await readQualifiedRuntimeReceiptSummary(baseDir, version)).workflow)
      ? "signed"
      : "ad-hoc";
  const activeBuild = await build(state.activeVersion);
  const signature =
    activeBuild === "ad-hoc"
      ? undefined
      : await verifySignedMacApp(
          NodePath.join(baseDir, "runtime", "versions", state.activeVersion, MAC_APP),
          host.run,
        ).then(
          () => "valid" as const,
          () => "invalid" as const,
        );
  const capability = await readRunningLauncherCapability(baseDir, host.processGuard);
  const services = await findService(baseDir, host.home);
  const service = services[0];
  const approval = await readSignedMacMove(binding);
  const report = {
    baseDir,
    activeVersion: state.activeVersion,
    activeSource: binding.activeSourceSha,
    activeBuild,
    ...(signature === undefined ? {} : { signature }),
    launcher:
      capability === undefined
        ? ("unavailable" as const)
        : {
            version: capability.launcherVersion,
            processId: capability.launcherPid,
            build: await build(capability.launcherVersion).catch(() => "unknown" as const),
            acceptsSignedBuild: capability.signedMacBuildProtocol === 1,
          },
    service:
      service === undefined
        ? ("missing" as const)
        : services.length > 1
          ? ("ambiguous" as const)
          : {
              label: service.identity.launchdLabel,
              program: service.program,
              startsActiveBuild: await startsVersion(baseDir, service.program, state.activeVersion),
            },
    updatePending: state.update?.status === "pending",
    approval: approval.state,
    ...(approval.state === "valid" ? { approvedSource: approval.move.targetSourceSha } : {}),
  };
  return {
    binding,
    report: { ...report, next: nextStep(report) },
    ...(services.length === 1 ? { identity: service!.identity } : {}),
  };
}

export const inspectSignedBuild = async (
  baseDir: string,
  host: SignedBuildHost,
): Promise<SignedBuildReport> => (await inspect(baseDir, host)).report;

export interface ApproveSignedBuildInput {
  readonly baseDir: string;
  readonly sourceCommit: string;
  readonly dryRun?: boolean;
}

/** Approves one source, for a limited time and one install attempt. Installs nothing. */
export async function approveSignedBuild(
  input: ApproveSignedBuildInput,
  host: SignedBuildHost,
): Promise<{ readonly report: SignedBuildReport; readonly approval?: SignedMacMove }> {
  if (!/^[a-f0-9]{40}$/.test(input.sourceCommit))
    return refuse("--source-commit must be one full commit SHA.");
  const { binding, report } = await inspect(input.baseDir, host);
  if (report.activeBuild === "signed") return refuse("This Mac already runs the signed build.");
  if (report.updatePending) return refuse("An update is running on this Mac.");
  // An older server would ignore the approval, and this command could not tell.
  if (host.cliVersion !== report.activeVersion)
    return refuse(
      `Run this with the installed build's own t3, version ${report.activeVersion}; this is ${host.cliVersion}.`,
    );
  if (report.launcher === "unavailable")
    return refuse("The running launcher has not reported what it accepts.");
  if (!report.launcher.acceptsSignedBuild)
    return refuse(
      `The running launcher (${report.launcher.version}) is too old to accept the signed build. Run \`t3 jones host signed-build restart-launcher\` first.`,
    );
  if (input.sourceCommit === report.activeSource)
    return refuse("This Mac already runs that source. Choose a newer one.");
  const selection = await NodeFSP.readFile(qualifiedRuntimeSelectionPath(binding), "utf8").catch(
    (cause: NodeJS.ErrnoException) => {
      if (cause.code === "ENOENT") return undefined;
      throw cause;
    },
  );
  if (selection !== undefined) {
    const staged = decodeStagedQualifiedRuntime(JSON.parse(selection) as unknown);
    if (staged === undefined) return refuse("The downloaded build is unreadable.");
    if (
      staged.receipt.sourceSha === input.sourceCommit &&
      !isSignedMacWorkflow(staged.receipt.workflow)
    )
      return refuse(
        "This Mac already downloaded the ad-hoc build of that source. Choose a newer source.",
      );
  }
  if (input.dryRun === true) return { report };
  return { report, approval: await approveSignedMacMove(binding, input.sourceCommit) };
}

/**
 * Checks that restarting the service puts the launcher on the active build, and returns which
 * service to restart. Undefined when the launcher already runs that build.
 */
export async function planLauncherRestart(
  baseDir: string,
  host: SignedBuildHost,
): Promise<{ readonly report: SignedBuildReport; readonly identity?: BootServiceIdentity }> {
  const { report, identity } = await inspect(baseDir, host);
  if (report.updatePending) return refuse("An update is running on this Mac.");
  if (report.signature === "invalid")
    return refuse("The installed app does not satisfy its signature, so it was not restarted.");
  if (report.service === "missing")
    return refuse(`No launch agent serves this home, such as ${BOOT_SERVICE_LAUNCHD_LABEL}.`);
  if (report.service === "ambiguous" || identity === undefined)
    return refuse("Two launch agents name this home. Remove the unused one first.");
  if (report.launcher !== "unavailable" && report.launcher.version === report.activeVersion)
    return { report };
  if (!report.service.startsActiveBuild)
    return refuse(
      `${report.service.label} would not start ${report.activeVersion}; its program is ${report.service.program}. Nothing was restarted.`,
    );
  return { report, identity };
}
