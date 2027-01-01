// oxlint-disable effecttsgo/node-builtin-import -- Shares the native plan IPC and read-only runtime readers with the offline CLI.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FleetHostStatus } from "@t3tools/contracts/jones/fleet-updates";
import {
  findInstallPlanResultPlan,
  JONES_INSTALL_PLAN_CLI_RESPONSE_BYTES,
  JonesInstallPlanCliResponse,
  type JonesInstallPlan,
  type JonesInstallPlanCliRequest,
} from "@t3tools/contracts/jones/installPlan";
import {
  INSTALL_STATUS_TOOL,
  JonesDiagnosticFleet,
  JonesDiagnosticOperation,
  JonesDiagnosticPlan,
  JonesDiagnosticUpdateState,
  JonesInstallDiagnosticsReport,
  projectInstallDiagnostics,
  safeInstallDiagnosticText,
  type InstallDiagnosticsInput,
} from "@t3tools/contracts/jones/jonesUpdateDiagnostics";
import { decodeServiceState } from "../../cloud/serviceProtocol.ts";
import {
  JonesUpdateProgress,
  type JonesUpdateState,
  type JonesMachineBuilds,
} from "@t3tools/contracts/jones/jonesUpdates";
import type { PeerLinkName } from "@t3tools/contracts/peerLink";
import { resolveDesktopAppControlAddress } from "@t3tools/shared/desktopAppControl";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { closedPlans, readInstallPlanDocument } from "@t3tools/shared/jones/installPlanStore";
import { readPrivateJson } from "@t3tools/shared/jones/privateJournal";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { sendDesktopAppControlRequest } from "../../cli/app.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import { isPeerTransportFailure } from "../peerTransport/PeerMcpTransport.ts";
import { FleetUpdates } from "../fleetUpdates/service.ts";
import { readFleetDiagnosticsEvidence } from "../fleetUpdates/store.ts";
import {
  evidenceDirectory,
  readPreparationJobs,
  readRetainedOperations,
} from "./diagnosticsEvidence.ts";
import { readJonesUpdateProgress, readJonesUpdateProgressHistory } from "./progress.ts";
import { JonesUpdates } from "./service.ts";

const isPlanResponse = Schema.is(JonesInstallPlanCliResponse);
const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const buildSha = /^[a-f0-9]{40}$/;
const isSha = (value: unknown): value is string =>
  typeof value === "string" && buildSha.test(value);

interface LocalReaders {
  readonly baseDir: string;
  readonly stateDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly architecture?: string;
  readonly liveHost?: Partial<JonesInstallDiagnosticsReport["host"]>;
  readonly updateState?: JonesUpdateState | null;
  readonly fleet?: FleetHostStatus | null;
  readonly links?: readonly PeerLinkName[];
  readonly warnings?: readonly string[];
  readonly desktopRead?: (planId: string | undefined) => Promise<JonesInstallPlanCliResponse>;
  readonly probePid?: (pid: number, signal: 0) => void;
}

type PlanReport = NonNullable<JonesInstallDiagnosticsReport["installPlan"]>;
type PeerReport = NonNullable<JonesInstallDiagnosticsReport["peerDiagnostics"]>;
type PeerAccess = { readonly fenced: boolean; readonly limits: PeerMcpClient.PeerCallLimits };

interface RawPlan {
  readonly source: PlanReport["source"];
  readonly error?: string;
  readonly current?: JonesInstallPlan;
  readonly last?: JonesInstallPlan;
}

/** Only the desktop's journal profile and non-secret build identity are used from the manifest. */
async function readActiveInstall(baseDir: string) {
  if (!(await evidenceDirectory(baseDir))) return undefined;
  const raw = await readPrivateJson(
    NodePath.join(baseDir, "runtime", "jones-active-install.json"),
    1 << 20,
  );
  if (raw === null || typeof raw !== "object") return undefined;
  const { environmentId, version, sourceSha, sourceTree, profile, protocol, owner } = raw as Record<
    string,
    unknown
  >;
  if (protocol !== 1) return undefined;
  return {
    desktop: owner === "desktop",
    environmentId: Option.getOrUndefined(decodeEnvironmentId(environmentId)),
    version: typeof version === "string" && version.length <= 128 ? version : undefined,
    installedSource:
      isSha(sourceSha) && isSha(sourceTree)
        ? { repository: "Jones-Systems/Jones-Code" as const, sha: sourceSha, tree: sourceTree }
        : undefined,
    profile:
      owner === "desktop" && typeof profile === "string" && profile.length <= 4096
        ? profile
        : undefined,
  };
}

// Only the selected installation is evidence for a restart. A download,
// pending trial or historical operation can point at an entirely different build.
async function selectedSource(baseDir: string, desktop: boolean, environmentId: EnvironmentId) {
  if (desktop) {
    const active = await readActiveInstall(baseDir);
    return active?.desktop && active.environmentId === environmentId
      ? (active.installedSource?.sha ?? null)
      : null;
  }
  if (!(await evidenceDirectory(baseDir))) return null;
  const state = decodeServiceState(
    await readPrivateJson(NodePath.join(baseDir, "runtime", "service-state.json"), 1 << 20),
  );
  return state?.update?.status === "committed"
    ? (state.update.qualified?.receipt.sourceSha ?? null)
    : null;
}

async function readPlanIpc(stateDir: string, planId?: string) {
  const userId = process.getuid?.();
  if (userId === undefined) throw new Error("Desktop user identity is unavailable.");
  const request: JonesInstallPlanCliRequest = {
    version: 1,
    requestId: NodeCrypto.randomUUID(),
    type: "jones-install-plan",
    action: { type: "inspect-status", ...(planId === undefined ? {} : { planId }) },
  };
  return sendDesktopAppControlRequest({
    address: resolveDesktopAppControlAddress({
      stateDir,
      platform: "darwin",
      tempDir: NodeOS.tmpdir(),
      userId,
      joinPath: NodePath.join,
    }),
    userId,
    request,
    isResponse: isPlanResponse,
    maxResponseBytes: JONES_INSTALL_PLAN_CLI_RESPONSE_BYTES,
    timeoutMs: 2500,
  });
}

async function readPlan(
  readers: LocalReaders,
  profile: string | undefined,
  planId?: string,
): Promise<RawPlan> {
  const stateDir = readers.stateDir ?? NodePath.join(readers.baseDir, "userdata");
  const response = await (readers.desktopRead ?? ((id) => readPlanIpc(stateDir, id)))(planId).catch(
    () => undefined,
  );
  if (response?.ok === true && response.result.refused === undefined) {
    const { state } = response.result;
    const exact =
      planId === undefined ? undefined : findInstallPlanResultPlan(response.result, planId);
    if (planId === undefined || exact !== undefined)
      return {
        source: "desktop_ipc",
        ...(state.current !== null && (planId === undefined || state.current.planId === planId)
          ? { current: state.current }
          : {}),
        ...(planId === undefined
          ? state.last === null
            ? {}
            : { last: state.last }
          : exact !== undefined && state.current?.planId !== planId
            ? { last: exact }
            : {}),
        ...(state.readOnly === undefined
          ? {}
          : { error: "Desktop reports a read-only plan view." }),
      };
  }
  if (!(await evidenceDirectory(readers.baseDir, "jones-install-plan")))
    return {
      source: "unavailable",
      error: "Desktop plan status and a local plan journal are unavailable.",
    };
  const journal = await readInstallPlanDocument({ home: readers.baseDir, profile });
  if (journal.kind !== "document")
    return {
      source: "unavailable",
      error:
        journal.kind === "unreadable"
          ? journal.message
          : "No plan journal was found for this desktop profile.",
    };
  const { current, last } = journal.document;
  const archived =
    planId === undefined
      ? (last ?? undefined)
      : closedPlans(journal.document).find((plan) => plan.planId === planId);
  return {
    source: "disk_fallback",
    ...(current !== null && (planId === undefined || current.planId === planId) ? { current } : {}),
    ...(archived === undefined ? {} : { last: archived }),
    error:
      planId !== undefined && current?.planId !== planId && archived === undefined
        ? "The requested plan was not found in the retained journal."
        : "Desktop plan status was unavailable. Showing the retained plan journal.",
  };
}

function uniqueDevices(devices: readonly PeerLinkName[]) {
  return [...new Map(devices.map((device) => [device.environmentId, device])).values()];
}

function resolveDevices(
  device: string,
  plans: RawPlan | undefined,
  links: readonly PeerLinkName[],
  host: { readonly environmentId: EnvironmentId | undefined; readonly label: string | undefined },
) {
  const planDevices = [plans?.current, plans?.last].flatMap((plan) =>
    plan === undefined
      ? []
      : [{ environmentId: plan.laptop.environmentId, label: "Laptop" }, ...plan.devices],
  );
  const local =
    host.environmentId === undefined
      ? []
      : [{ environmentId: host.environmentId, label: host.label ?? "This host" }];
  const candidates = [...local, ...planDevices, ...links];
  const exact = candidates.filter(({ environmentId }) => environmentId === device);
  return uniqueDevices(
    exact.length > 0
      ? exact
      : candidates.filter(({ label }) => label.toLowerCase() === device.toLowerCase()),
  );
}

function filterPlan(
  plan: JonesInstallPlan | undefined,
  ids: ReadonlySet<EnvironmentId> | undefined,
) {
  return plan === undefined
    ? undefined
    : projectInstallDiagnostics(JonesDiagnosticPlan, {
        ...plan,
        devices:
          ids === undefined
            ? plan.devices
            : plan.devices.filter(({ environmentId }) => ids.has(environmentId)),
        ...(ids === undefined || plan.manualClosure === undefined
          ? {}
          : {
              manualClosure: {
                ...plan.manualClosure,
                devices: plan.manualClosure.devices.filter(({ environmentId }) =>
                  ids.has(environmentId),
                ),
              },
            }),
      });
}

async function readDiskFleet(
  baseDir: string,
  hostId: EnvironmentId | undefined,
  operationId?: string,
): Promise<FleetHostStatus | null> {
  if (!(await evidenceDirectory(baseDir, "jones-fleet"))) return null;
  const { enrollment, record, operation } = await readFleetDiagnosticsEvidence(
    baseDir,
    operationId,
  );
  if (enrollment === null || (hostId !== undefined && hostId !== enrollment.environmentId))
    return null;
  const leader = record?.leader?.enrollmentId === enrollment.enrollmentId ? record.leader : null;
  const directive =
    record?.directive?.enrollmentId === enrollment.enrollmentId ? record.directive : undefined;
  return {
    environmentId: enrollment.environmentId,
    enrollment,
    update: null,
    operationProtocol: null,
    operation: operation?.input.environmentId === enrollment.environmentId ? operation : null,
    ...(record === null || !enrollment.enabled
      ? {}
      : {
          follower: {
            protocol: 1,
            state: "unavailable",
            leaderSource: leader?.committedSource ?? null,
            ...(leader === null ? {} : { leaderPublishedAt: leader.publishedAt }),
            ...(leader?.revision === undefined
              ? {}
              : { leaderReport: { revision: leader.revision, ordered: true } }),
            ...(directive === undefined ? {} : { planDirective: directive }),
            ...(record.operation === null ? {} : { operationId: record.operation.operationId }),
            reason:
              "Live follower state and blockers are unavailable. Showing retained fleet evidence.",
          },
        }),
  };
}

/** A read-only snapshot. Live state and retained records each keep their own provenance. */
export const readHostInstallDiagnostics = Effect.fn("InstallDiagnostics.readHost")(function* (
  input: InstallDiagnosticsInput,
  readers: LocalReaders,
) {
  const capturedAt = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
  const platform = readers.platform ?? (yield* HostProcess.Platform);
  const architecture = readers.architecture ?? (yield* HostProcess.Architecture);
  return yield* Effect.promise(async (): Promise<JonesInstallDiagnosticsReport> => {
    const warnings = [...(readers.warnings ?? [])];
    async function read<A>(fn: () => Promise<A>, warning: string): Promise<A | undefined> {
      try {
        return await fn();
      } catch {
        warnings.push(warning);
        return undefined;
      }
    }
    const active = await read(
      () => readActiveInstall(readers.baseDir),
      "The retained active install manifest could not be read.",
    );
    const updateState =
      projectInstallDiagnostics(JonesDiagnosticUpdateState, readers.updateState) ?? null;
    const candidateId =
      readers.liveHost?.environmentId ?? updateState?.environmentId ?? active?.environmentId;
    const fleet =
      projectInstallDiagnostics(
        JonesDiagnosticFleet,
        readers.fleet ??
          (await read(
            () => readDiskFleet(readers.baseDir, candidateId, input.operationId),
            "Retained fleet evidence could not be read.",
          )),
      ) ?? null;
    const environmentId = candidateId ?? fleet?.environmentId;
    const host = {
      environmentId,
      label: readers.liveHost?.label,
      version: updateState?.currentVersion ?? readers.liveHost?.version ?? active?.version,
      installedSource:
        updateState?.installedSource ??
        readers.liveHost?.installedSource ??
        active?.installedSource,
      platform,
      architecture,
    };
    const links = readers.links ?? [];
    const rawPlan =
      input.includePlan !== false && platform === "darwin"
        ? ((await read(
            () => readPlan(readers, active?.profile, input.planId),
            "The Desktop plan could not be read safely.",
          )) ?? { source: "unavailable" as const })
        : undefined;
    const matches =
      input.device === undefined ? undefined : resolveDevices(input.device, rawPlan, links, host);
    if (matches?.length === 0)
      warnings.push("The requested device was not found in local or linked evidence.");
    if ((matches?.length ?? 0) > 1)
      warnings.push("The device label is ambiguous. Use an exact environment ID.");
    const match = matches?.length === 1 ? matches[0] : undefined;
    const selectedIds =
      matches === undefined ? undefined : new Set(matches.map((device) => device.environmentId));
    const installPlan =
      rawPlan === undefined
        ? undefined
        : {
            source: rawPlan.source,
            error: rawPlan.error,
            current: filterPlan(rawPlan.current, selectedIds),
            last: filterPlan(rawPlan.last, selectedIds),
            matchedDevice: match,
            matchedDevices: matches,
          };
    // Match even without a plan (e.g. Linux), so label-based peer reads can still resolve.
    const peerTarget =
      input.peerEnvironmentId ??
      (match?.environmentId !== environmentId &&
      match?.environmentId !== rawPlan?.current?.laptop.environmentId &&
      match?.environmentId !== rawPlan?.last?.laptop.environmentId
        ? match?.environmentId
        : undefined);
    const progress =
      updateState?.progress ??
      (await read(
        async () =>
          (await evidenceDirectory(readers.baseDir))
            ? readJonesUpdateProgress(readers.baseDir)
            : undefined,
        "Retained updater progress could not be read.",
      ));
    const progressHistory =
      updateState?.progressHistory ??
      (await read(
        async () =>
          (await evidenceDirectory(readers.baseDir))
            ? readJonesUpdateProgressHistory(readers.baseDir)
            : [],
        "Retained progress history could not be read.",
      )) ??
      [];
    const activeReceipt = readers.updateState?.operation;
    const retained =
      (await read(
        () => readRetainedOperations(readers.baseDir, input.operationId),
        "Retained operation receipts could not be read.",
      )) ?? [];
    const operations = [...retained];
    if (
      activeReceipt !== undefined &&
      (input.operationId === undefined || input.operationId === activeReceipt.operationId)
    ) {
      const prior = operations.findIndex(
        ({ operationId }) => operationId === activeReceipt.operationId,
      );
      if (prior < 0) operations.push(activeReceipt);
      else if (operations[prior]!.updatedAt <= activeReceipt.updatedAt)
        operations[prior] = activeReceipt;
    }
    const boundOperations = operations
      .filter(
        ({ environmentId: receiptHost }) =>
          environmentId === undefined || receiptHost === environmentId,
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 10);
    if (input.operationId !== undefined && boundOperations.length === 0 && peerTarget === undefined)
      warnings.push("No local receipt was found for the requested operation.");
    const linkedJobIds = [
      ...boundOperations.filter(({ phase }) =>
        ["held", "failed", "running", "accepted", "adopting", "stop-requested"].includes(phase),
      ),
      ...boundOperations,
    ].flatMap(({ jobId }) => (jobId === undefined ? [] : [jobId]));
    const preparationJobs =
      (await read(
        () => readPreparationJobs(readers.baseDir, linkedJobIds, readers.probePid),
        "Preparation lifecycle evidence could not be read.",
      )) ?? [];
    const hasRetained =
      fleet !== null ||
      active !== undefined ||
      boundOperations.length > 0 ||
      preparationJobs.length > 0 ||
      progress !== undefined ||
      progressHistory.length > 0 ||
      installPlan?.source === "disk_fallback" ||
      installPlan?.source === "desktop_ipc";
    const source =
      readers.liveHost !== undefined
        ? "live"
        : updateState !== null || hasRetained
          ? "disk_fallback"
          : "unavailable";
    if (source !== "live")
      warnings.push(
        source === "unavailable"
          ? "No local updater evidence was available."
          : "Disk records show retained evidence and may be older than live status.",
      );
    const projected = projectInstallDiagnostics(JonesInstallDiagnosticsReport, {
      schema: 1,
      capturedAt,
      source,
      warnings,
      host,
      updateState,
      progress: projectInstallDiagnostics(JonesUpdateProgress, progress),
      progressHistory: progressHistory.flatMap(
        (entry) => projectInstallDiagnostics(JonesUpdateProgress, entry) ?? [],
      ),
      fleet,
      installPlan,
      linkedEnvironments: readers.links,
      operations: boundOperations.flatMap(
        (receipt) => projectInstallDiagnostics(JonesDiagnosticOperation, receipt) ?? [],
      ),
      preparationJobs,
      peerDiagnostics:
        peerTarget === undefined || peerTarget === environmentId
          ? undefined
          : {
              targetEnvironmentId: peerTarget,
              targetLabel:
                links.find(({ environmentId }) => environmentId === peerTarget)?.label ??
                match?.label,
              status: "unavailable",
              error: "A live environment connection is needed to read the selected peer.",
            },
    });
    return (
      projected ?? {
        schema: 1,
        capturedAt,
        source: "unavailable",
        warnings: ["The local evidence could not be represented safely."],
        host: { platform, architecture },
        updateState: null,
        fleet: null,
        operations: [],
        preparationJobs: [],
      }
    );
  });
});

function peerFailure(failure: {
  readonly message: string;
  readonly deliveryDisposition?: string;
}): Pick<PeerReport, "status" | "error"> {
  if (
    /(?:unknown tool|tool not found|no such tool|not registered|does not exist)/i.test(
      failure.message,
    ) &&
    failure.message.includes(INSTALL_STATUS_TOOL)
  )
    return {
      status: "unsupported_peer",
      error: "The linked server does not expose t3_install_status.",
    };
  if (isPeerTransportFailure(failure) || failure.deliveryDisposition === "destination_unreachable")
    return {
      status: "unreachable",
      error: "The linked server did not answer the diagnostics read.",
    };
  return { status: "unavailable", error: "The linked server did not return usable diagnostics." };
}

export class InstallDiagnostics extends Context.Service<
  InstallDiagnostics,
  {
    readonly machineBuilds: Effect.Effect<JonesMachineBuilds>;
    readonly read: (
      input: InstallDiagnosticsInput,
      access: PeerAccess,
    ) => Effect.Effect<JonesInstallDiagnosticsReport>;
  }
>()("t3/jones/updates/diagnostics/InstallDiagnostics") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const updater = yield* JonesUpdates;
  const fleet = yield* FleetUpdates;
  const links = yield* PeerLinks.PeerLinks;
  const peer = yield* PeerMcpClient.PeerMcpClient;
  const readPeer = Effect.fn("InstallDiagnostics.readPeer")(function* (
    target: PeerReport,
    input: InstallDiagnosticsInput,
    access: PeerAccess,
  ) {
    const { targetEnvironmentId, targetLabel } = target;
    if (access.fenced)
      return {
        ...target,
        status: "fenced",
        error: "A linked invocation cannot forward this read again.",
      } satisfies PeerReport;
    if (!(yield* links.enabled))
      return {
        ...target,
        status: "unlinked",
        error: "Linked environments are disabled here.",
      } satisfies PeerReport;
    const binding = yield* Effect.gen(function* () {
      const generation = yield* links.currentGeneration(targetEnvironmentId);
      const link = yield* links.get(targetEnvironmentId);
      if (
        Option.isNone(link) ||
        Option.isNone(generation) ||
        !DateTime.isGreaterThan(link.value.expiresAt, yield* DateTime.now)
      )
        return undefined;
      return { generation: generation.value, label: link.value.label };
    }).pipe(Effect.orElseSucceed(() => undefined));
    if (binding === undefined)
      return {
        ...target,
        status: "unlinked",
        error: "No active link exists for the selected environment.",
      } satisfies PeerReport;
    const label = safeInstallDiagnosticText(binding.label) || targetLabel;
    return yield* peer
      .call({
        environmentId: targetEnvironmentId,
        expectedGeneration: binding.generation,
        recordLinkMetadata: false,
        tool: INSTALL_STATUS_TOOL,
        arguments: {
          ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
          ...(input.planId === undefined ? {} : { planId: input.planId }),
          ...(input.includePlan === undefined ? {} : { includePlan: input.includePlan }),
        },
        limits: access.limits,
        success: JonesInstallDiagnosticsReport,
      })
      .pipe(
        Effect.map((result): PeerReport => {
          const report = projectInstallDiagnostics(JonesInstallDiagnosticsReport, result);
          if (report === undefined || report.host.environmentId !== targetEnvironmentId)
            return {
              targetEnvironmentId,
              ...(label === undefined ? {} : { targetLabel: label }),
              status: "unavailable",
              error: "The diagnostics did not identify the selected environment.",
            };
          const { peerDiagnostics: _nested, ...local } = report;
          return {
            targetEnvironmentId,
            ...(label === undefined ? {} : { targetLabel: label }),
            status: "ok",
            report: local,
          };
        }),
        Effect.catch((error) =>
          Effect.succeed({
            targetEnvironmentId,
            ...(label === undefined ? {} : { targetLabel: label }),
            ...peerFailure(error),
          }),
        ),
        Effect.timeoutOrElse({
          duration: "12 seconds",
          orElse: () =>
            Effect.succeed({
              ...target,
              status: "unreachable" as const,
              error: "The linked diagnostics read timed out.",
            }),
        }),
      );
  });
  const read = Effect.fn("InstallDiagnostics.read")(function* (
    input: InstallDiagnosticsInput,
    access: PeerAccess,
  ) {
    const descriptor = yield* environment.getDescriptor;
    const updateState = yield* updater.state();
    const fleetStatus = yield* Effect.tryPromise({
      try: () => evidenceDirectory(config.baseDir, "jones-fleet"),
      catch: () => undefined,
    }).pipe(
      Effect.flatMap((found) =>
        found ? fleet.inspectStatus(input.operationId) : Effect.succeed(null),
      ),
      Effect.orElseSucceed(() => null),
    );
    const names = yield* links.names.pipe(Effect.orElseSucceed(() => []));
    const report = yield* readHostInstallDiagnostics(input, {
      baseDir: config.baseDir,
      stateDir: config.stateDir,
      updateState,
      fleet: fleetStatus,
      links: names,
      liveHost: {
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        version: descriptor.serverVersion,
        ...(descriptor.jonesSource === undefined
          ? {}
          : { installedSource: descriptor.jonesSource }),
      },
    });
    return report.peerDiagnostics === undefined
      ? report
      : { ...report, peerDiagnostics: yield* readPeer(report.peerDiagnostics, input, access) };
  });
  const machineBuilds = Effect.gen(function* () {
    const descriptor = yield* environment.getDescriptor;
    const { environmentId, serverVersion, jonesSource } = descriptor;
    const desktop = config.mode === "desktop";
    const state = yield* updater.state();
    const installed = yield* Effect.promise(() =>
      selectedSource(config.baseDir, desktop, environmentId).catch(() => null),
    );
    // In desktop mode the updater mirrors Electron, not the server process.
    const current =
      state?.environmentId === undefined || state.environmentId === environmentId ? state : null;
    const receipt =
      !desktop && current?.currentVersion === serverVersion ? current.installedSource : undefined;
    return {
      environmentId,
      server: { version: serverVersion, sha: jonesSource?.sha ?? receipt?.sha ?? null },
      desktop: desktop
        ? { version: current?.currentVersion ?? null, sha: current?.installedSource?.sha ?? null }
        : null,
      installed,
    };
  });
  return InstallDiagnostics.of({ read, machineBuilds });
});
export const layer = Layer.effect(InstallDiagnostics, make);

export function formatHostInstallDiagnostics(report: JonesInstallDiagnosticsReport): string {
  const state = report.updateState;
  const progress = report.progress;
  const plan = report.installPlan;
  const host = report.host;
  const lines = [
    `# Jones Code install diagnostics · ${host.label ?? host.environmentId ?? "Local host"}`,
    `Captured ${report.capturedAt} (${report.source})`,
    `Build: ${host.version ?? "unavailable"} · ${host.installedSource?.sha ?? "source unavailable"} · ${host.platform}/${host.architecture}`,
    `Updater: ${state?.phase ?? "unavailable"}${state?.message === undefined ? "" : ` · ${state.message}`}`,
  ];
  for (const entry of [
    ...(progress === undefined ? [] : [progress]),
    ...(report.progressHistory ?? []),
  ]) {
    lines.push(
      `- ${entry.kind} ${entry.operationId ?? "without operation ID"} · ${entry.phase} · ${entry.stepIndex}/${entry.stepCount} ${entry.stepLabel}${entry.error === undefined ? "" : ` · ${entry.error.code} · ${entry.error.message}`}`,
    );
    for (const step of entry.steps ?? [])
      lines.push(
        `  - ${step.label}${step.endedAt ? ` · ended ${step.endedAt}` : step.startedAt ? ` · started ${step.startedAt}` : ""}`,
      );
  }
  if (report.fleet !== null)
    lines.push(
      `Fleet: ${report.fleet.enrollment?.enabled === true ? "enrolled" : "not enrolled"} · ${report.fleet.follower?.state ?? "follower state unavailable"}${report.fleet.follower?.planDirective === undefined ? "" : ` · directive ${report.fleet.follower.planDirective.directiveId}`}`,
    );
  for (const receipt of report.operations)
    lines.push(
      `- Operation ${receipt.operationId} · ${receipt.action.kind} · ${receipt.phase}${receipt.code === undefined ? "" : ` · ${receipt.code}`}${receipt.message === undefined ? "" : ` · ${receipt.message}`}`,
    );
  for (const job of report.preparationJobs) {
    const worker = job.lifecycle?.worker;
    lines.push(
      `- Preparation ${job.jobId} · ${job.kind ?? "unknown kind"} · ${job.lifecycle?.state ?? "lifecycle unavailable"}${worker === undefined ? "" : ` · PID ${worker.pid} (${worker.alive === null ? "unknown" : worker.alive ? "alive" : "absent"})`}${job.effects === undefined ? "" : ` · ${job.effects.phase}${job.effects.device === undefined ? "" : ` ${job.effects.device}`}`}${job.result?.error === undefined ? "" : ` · ${job.result.error.message}`}${job.recovery === undefined ? "" : ` · ${job.recovery.disposition}`}`,
    );
  }
  if (plan !== undefined) {
    lines.push(`Install plan: ${plan.source}${plan.error === undefined ? "" : ` · ${plan.error}`}`);
    for (const entry of [plan.current, plan.last]) {
      if (entry === undefined) continue;
      lines.push(
        `- ${entry.planId} rev ${entry.revision} · ${entry.target.version} · ${entry.target.sourceSha}${entry.cancelled ? " · cancelled" : ""}`,
      );
      for (const device of entry.devices)
        lines.push(
          `  - ${device.label} · ${device.membership} · ${device.operations.at(-1)?.receipt?.phase ?? "no operation receipt"}`,
        );
    }
  }
  for (const warning of report.warnings) lines.push(`Warning: ${warning}`);
  const peer = report.peerDiagnostics;
  if (peer !== undefined) {
    lines.push(
      `\nPeer ${peer.targetLabel ?? peer.targetEnvironmentId}: ${peer.status}${peer.error === undefined ? "" : ` · ${peer.error}`}`,
    );
    if (peer.report !== undefined) lines.push(formatHostInstallDiagnostics(peer.report));
  }
  return lines.join("\n");
}
