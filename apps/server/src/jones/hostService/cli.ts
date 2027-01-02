import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ProcessRunner from "../../processRunner.ts";
import * as HostService from "./HostService.ts";
import * as HostServiceConfig from "./HostServiceConfig.ts";
import type { SignedBuildReport } from "./signedBuild.ts";

import { historyMirrorCommand } from "../historyMirror/cli.ts";
import { installDoctorCommand } from "../updates/installDoctorCli.ts";
import { installRecoveryCommand } from "../updates/installRecoveryCli.ts";

const encodeStatusJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));
const encodeUnknownJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const baseFlags = {
  baseDir: Flag.String("base-dir").pipe(
    Flag.withDescription("Explicit absolute Jones service home."),
  ),
};
const dryRun = Flag.Boolean("dry-run").pipe(Flag.withDefault(false));
const artifactFlags = {
  artifactDir: Flag.String("artifact-dir"),
  expectSourceCommit: Flag.String("expect-source-commit"),
};

const stage = Command.make("stage-runtime", { ...baseFlags, ...artifactFlags }).pipe(
  Command.withDescription("Stage only a verified local Jones runtime artifact."),
  Command.withHandler((input) =>
    Effect.gen(function* () {
      const service = yield* HostService.HostService;
      const result = yield* service.stageRuntime(input);
      yield* Console.log(`Verified Jones runtime staged at ${result.versionDir}`);
    }),
  ),
);
const setup = Command.make("setup", {
  ...baseFlags,
  port: Flag.Int("port"),
  artifactDir: artifactFlags.artifactDir.pipe(Flag.optional),
  expectSourceCommit: artifactFlags.expectSourceCommit.pipe(Flag.optional),
  tailscaleServePort: Flag.Int("tailscale-serve-port").pipe(Flag.optional),
  allowLingerEnable: Flag.Boolean("allow-linger-enable").pipe(Flag.withDefault(false)),
  dryRun,
}).pipe(
  Command.withDescription("Plan and reconcile the Jones user service with a stable loopback port."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const service = yield* HostService.HostService;
      const input = {
        baseDir: flags.baseDir,
        port: flags.port,
        dryRun: flags.dryRun,
        allowLingerEnable: flags.allowLingerEnable,
        ...(Option.isSome(flags.artifactDir) ? { artifactDir: flags.artifactDir.value } : {}),
        ...(Option.isSome(flags.expectSourceCommit)
          ? { expectSourceCommit: flags.expectSourceCommit.value }
          : {}),
        ...(Option.isSome(flags.tailscaleServePort)
          ? { tailscaleServePort: flags.tailscaleServePort.value }
          : {}),
      };
      const plan = yield* service.plan(input);
      yield* Console.log(
        ["Jones host effect plan:", ...plan.effects.map((effect) => `  ${effect}`)].join("\n"),
      );
      const result = yield* service.setup(input);
      yield* Console.log(
        [result.state, ...result.warnings, `Next: ${result.plan.nextStep}`].join("\n"),
      );
    }),
  ),
);
const adopt = Command.make("adopt", {
  ...baseFlags,
  activeArtifactDir: Flag.String("active-artifact-dir"),
  activeSourceCommit: Flag.String("active-source-commit"),
  launcherArtifactDir: Flag.String("launcher-artifact-dir"),
  launcherSourceCommit: Flag.String("launcher-source-commit"),
  launcherPointer: Flag.Boolean("launcher-pointer").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Bootstrap a stable launcher entry point for later launcher handoff."),
  ),
  supersedeExecstart: Flag.Boolean("supersede-execstart").pipe(Flag.withDefault(false)),
  launchdLabel: Flag.Literals("launchd-label", ["com.t3tools.t3code.service"]).pipe(Flag.optional),
  retainedExecutable: Flag.String("retained-executable").pipe(Flag.optional),
  legacyDirectServe: Flag.Boolean("legacy-direct-serve").pipe(Flag.withDefault(false)),
  acceptUnattestedChildCapability: Flag.Boolean("accept-unattested-child-capability").pipe(
    Flag.withDefault(false),
    Flag.withDescription(
      "Accept launcher-only evidence for bound legacy bootstrap or the exact supported pre-publisher private setup artifact; never claim child Install.",
    ),
  ),
  serviceUnit: Flag.Literals("service-unit", ["jones-code.service", "t3code.service"]).pipe(
    Flag.optional,
  ),
  serviceUnitSha256: Flag.String("service-unit-sha256").pipe(Flag.optional),
  taskOperationId: Flag.String("task-operation-id").pipe(Flag.optional),
  taskHandoffSha256: Flag.String("task-handoff-sha256").pipe(Flag.optional),
  taskDropin: Flag.String("task-dropin").pipe(Flag.optional),
  preserveDropin: Flag.String("preserve-dropin").pipe(Flag.atLeast(0)),
  dryRun,
}).pipe(
  Command.withDescription(
    "Enroll exact Actions artifacts and adopt a qualified launcher while retaining the active server version.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const input = {
        baseDir: flags.baseDir,
        activeArtifactDir: flags.activeArtifactDir,
        activeSourceCommit: flags.activeSourceCommit,
        launcherArtifactDir: flags.launcherArtifactDir,
        launcherSourceCommit: flags.launcherSourceCommit,
        dryRun: flags.dryRun,
        supersedeExecstart: flags.supersedeExecstart,
        ...(flags.launcherPointer ? { launcherPointer: true } : {}),
        legacyDirectServe: flags.legacyDirectServe,
        acceptUnattestedChildCapability: flags.acceptUnattestedChildCapability,
        preserveDropin: flags.preserveDropin,
        ...(Option.isSome(flags.launchdLabel) ? { launchdLabel: flags.launchdLabel.value } : {}),
        ...(Option.isSome(flags.retainedExecutable)
          ? { retainedExecutable: flags.retainedExecutable.value }
          : {}),
        ...(Option.isSome(flags.serviceUnit) ? { serviceUnit: flags.serviceUnit.value } : {}),
        ...(Option.isSome(flags.serviceUnitSha256)
          ? { serviceUnitSha256: flags.serviceUnitSha256.value }
          : {}),
        ...(Option.isSome(flags.taskOperationId)
          ? { taskOperationId: flags.taskOperationId.value }
          : {}),
        ...(Option.isSome(flags.taskHandoffSha256)
          ? { taskHandoffSha256: flags.taskHandoffSha256.value }
          : {}),
        ...(Option.isSome(flags.taskDropin) ? { taskDropin: flags.taskDropin.value } : {}),
      };
      const service = yield* HostService.HostService;
      const plan = yield* service.planAdoption(input);
      yield* Console.log(
        ["Jones host adoption effect plan:", ...plan.effects.map((effect) => `  ${effect}`)].join(
          "\n",
        ),
      );
      if (plan.recovery !== undefined)
        yield* Console.log(["Recovery requires separate review:", ...plan.recovery].join("\n"));
      const result = yield* service.adopt(input);
      yield* Console.log(
        `${result.state}: launcher ${result.plan.launcherVersion}; active server ${result.plan.activeVersion}`,
      );
    }),
  ),
);
const adoptSystem = Command.make("adopt-system", {
  ...baseFlags,
  systemUnit: Flag.String("system-unit"),
  port: Flag.Int("port"),
  launcherPointer: Flag.Boolean("launcher-pointer").pipe(Flag.withDefault(false)),
  retainedExecutable: Flag.String("retained-executable"),
  activeArtifactDir: Flag.String("active-artifact-dir"),
  activeSourceCommit: Flag.String("active-source-commit"),
  launcherArtifactDir: Flag.String("launcher-artifact-dir"),
  launcherSourceCommit: Flag.String("launcher-source-commit"),
  acceptUnattestedChildCapability: Flag.Boolean("accept-unattested-child-capability").pipe(
    Flag.withDefault(false),
    Flag.withDescription(
      "Accept launcher-only evidence for the exact pre-publisher private setup build; never claim child Install.",
    ),
  ),
  approvedPlanSha256: Flag.String("approved-plan-sha256").pipe(
    Flag.optional,
    Flag.withDescription("Apply only when the current plan has this reviewed SHA-256."),
  ),
  dryRun,
}).pipe(
  Command.withDescription(
    "Plan, or apply one reviewed plan, to adopt a qualified launcher for an existing system unit running the retained private setup build.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const input = {
        baseDir: flags.baseDir,
        systemUnit: flags.systemUnit,
        ...(flags.launcherPointer ? { launcherPointer: true } : {}),
        port: flags.port,
        retainedExecutable: flags.retainedExecutable,
        activeArtifactDir: flags.activeArtifactDir,
        activeSourceCommit: flags.activeSourceCommit,
        launcherArtifactDir: flags.launcherArtifactDir,
        launcherSourceCommit: flags.launcherSourceCommit,
        acceptUnattestedChildCapability: flags.acceptUnattestedChildCapability,
      };
      const service = yield* HostService.HostService;
      const planned = yield* service.planSystemAdoption(input);
      const bootstrap = planned.bootstrap;
      yield* Console.log(
        [
          `Jones system adoption plan SHA-256: ${planned.planSha256}`,
          ...planned.plan.effects.map((effect) => `  ${effect}`),
          `Owned drop-in ${planned.plan.ownedDropin.path}:`,
          planned.plan.ownedDropin.text,
          `Root bootstrap observed: worker ${bootstrap.worker}, policy ${bootstrap.policy}.`,
          "Root bootstrap manifest (a separate approved root operation; adoption installs none):",
          ...planned.manifest.files.flatMap((file) => [
            `  ${file.path} mode ${file.mode} sha256 ${file.sha256} from ${file.source}`,
            ...(file.text === undefined ? [] : [file.text]),
          ]),
          `  enable ${planned.manifest.enable.join(", ")}`,
        ].join("\n"),
      );
      if (flags.dryRun) return;
      if (
        Option.isNone(flags.approvedPlanSha256) ||
        flags.approvedPlanSha256.value !== planned.planSha256
      )
        return yield* new HostService.HostServiceError({
          operation: "adopt-system",
          reason:
            "Apply requires --approved-plan-sha256 equal to the reviewed plan; nothing was changed.",
        });
      const result = yield* service.adoptSystem({
        ...input,
        approvedPlanSha256: flags.approvedPlanSha256.value,
      });
      yield* Console.log(
        `adopted: launcher ${result.plan.launcher.version} PID ${result.launcherProcessId}; retained child ${result.plan.active.version} PID ${result.childProcessId}; child Install unattested`,
      );
    }),
  ),
);
const status = Command.make("status", {
  ...baseFlags,
  json: Flag.Boolean("json").pipe(Flag.withDefault(false)),
}).pipe(
  Command.withDescription("Read Jones service, provenance, runtime and Serve ownership status."),
  Command.withHandler((input) =>
    Effect.gen(function* () {
      const service = yield* HostService.HostService;
      const result = yield* service.status(input);
      const statusJson = input.json ? yield* encodeStatusJson(result) : undefined;
      const sleepJson =
        result.mac === undefined ? undefined : yield* encodeUnknownJson(result.mac.sleep);
      yield* Console.log(
        input.json
          ? statusJson
          : [
              `Jones host: ${result.baseDir}`,
              `Runtime: ${result.activeVersion ?? "missing"} · provenance ${result.provenance}`,
              `Jones service: ${result.service === "unknown" ? "unknown" : result.service.installed ? (result.service.current ? "current" : "needs reconciliation") : "not installed"}`,
              ...result.serviceProblems.map((problem) => `  ${problem}`),
              `Config: ${typeof result.config === "string" ? result.config : `loopback ${result.config.port}, Serve ${result.config.tailscaleServePort ?? "not claimed"}`}`,
              `Live runtime: ${typeof result.runtime === "string" ? result.runtime : `pid ${result.runtime.pid}, port ${result.runtime.port}, serviceManaged ${result.runtime.serviceManaged === true}, environmentId ${result.runtime.environmentId ?? "unknown"}`}`,
              `Serve mapping: ${typeof result.serve === "string" ? result.serve : `${result.serve._tag}${"reason" in result.serve ? ` (${result.serve.reason})` : ""}`}`,
              `Serve descriptor environment match: ${result.serveEndpoint.environmentMatch} (host side only; remote reach unverified)`,
              `Foreign upstream unit: ${result.foreignUpstreamUnit.present} · not managed`,
              ...(result.mac === undefined
                ? []
                : [
                    `Mac: ${result.mac.consoleUser}; loaded ${result.mac.loaded}; running ${result.mac.running}; auto-login ${result.mac.autoLogin}; sleep ${sleepJson}`,
                  ]),
            ].join("\n"),
      );
    }),
  ),
);
const routeRemove = Command.make("route-remove", { ...baseFlags, dryRun }).pipe(
  Command.withDescription("Remove only the exact Serve mapping recorded in Jones host config."),
  Command.withHandler((input) =>
    Effect.gen(function* () {
      const service = yield* HostService.HostService;
      const result = yield* service.routeRemove(input);
      yield* Console.log(`Jones route: ${result.state} · observed ${result.mapping._tag}`);
    }),
  ),
);

const describeSignedBuild = (report: SignedBuildReport) =>
  [
    `Jones host: ${report.baseDir}`,
    `Server: ${report.activeVersion} · ${report.activeBuild} build · source ${report.activeSource}`,
    ...(report.signature === undefined ? [] : [`Signature: ${report.signature}`]),
    report.launcher === "unavailable"
      ? "Launcher: not reported"
      : `Launcher: ${report.launcher.version} · ${report.launcher.build} build · PID ${report.launcher.processId} · ${report.launcher.acceptsSignedBuild ? "accepts" : "does not accept"} the signed build`,
    typeof report.service === "string"
      ? `Service: ${report.service}`
      : `Service: ${report.service.label} · next start ${report.service.startsActiveBuild ? "opens the active build" : "does not open the active build"}`,
    `Approval: ${report.approval}${report.approvedSource === undefined ? "" : ` for ${report.approvedSource}`}`,
    `Next: ${report.next}`,
  ].join("\n");
const signedBuildStatus = Command.make("status", {
  ...baseFlags,
  json: Flag.Boolean("json").pipe(Flag.withDefault(false)),
}).pipe(
  Command.withDescription(
    "Read which build this Mac's server and launcher run, and the next step of the move.",
  ),
  Command.withHandler((input) =>
    Effect.gen(function* () {
      const service = yield* HostService.HostService;
      const report = yield* service.signedBuildStatus({ baseDir: input.baseDir });
      yield* Console.log(
        input.json ? yield* encodeStatusJson(report) : describeSignedBuild(report),
      );
    }),
  ),
);
const signedBuildApprove = Command.make("approve", {
  ...baseFlags,
  sourceCommit: Flag.String("source-commit").pipe(
    Flag.withDescription("The full commit SHA of the signed build to move to."),
  ),
  dryRun,
}).pipe(
  Command.withDescription(
    "Let this Mac leave ad-hoc builds for the signed build of one source. Lasts two hours and one install attempt; installs nothing.",
  ),
  Command.withHandler((input) =>
    Effect.gen(function* () {
      const service = yield* HostService.HostService;
      const { report, approval } = yield* service.approveSignedBuild(input);
      yield* Console.log(
        approval === undefined
          ? `dry-run: would approve the signed build of ${input.sourceCommit} for ${report.activeVersion}. Nothing was written.`
          : `Approved the signed build of ${approval.targetSourceSha} until ${approval.expiresAt}, for one install attempt. Now check, download and install it.`,
      );
    }),
  ),
);
const signedBuildRestart = Command.make("restart-launcher", { ...baseFlags, dryRun }).pipe(
  Command.withDescription(
    "Restart this Mac's service so its launcher runs the active build. Ends running work on this Mac.",
  ),
  Command.withHandler((input) =>
    Effect.gen(function* () {
      const service = yield* HostService.HostService;
      const { state, label, report } = yield* service.restartLauncher(input);
      yield* Console.log(
        {
          current: `The launcher already runs ${report.activeVersion}. Nothing was restarted.`,
          "dry-run": `dry-run: would restart ${label} so its launcher runs ${report.activeVersion}. Nothing was changed.`,
          queued: `Queued a restart of ${label}. Run status again once this Mac is back.`,
          restarted: `Restarted ${label}.\n${describeSignedBuild(report)}`,
        }[state],
      );
    }),
  ),
);
const signedBuild = Command.make("signed-build").pipe(
  Command.withDescription("Move a Mac service host to the Developer ID signed build."),
  Command.withSubcommands([signedBuildStatus, signedBuildApprove, signedBuildRestart]),
);

export const jonesCommand = Command.make("jones").pipe(
  Command.withSubcommands([
    installRecoveryCommand,
    installDoctorCommand,
    historyMirrorCommand,
    Command.make("host").pipe(
      Command.withSubcommands([stage, setup, adopt, adoptSystem, signedBuild, status, routeRemove]),
    ),
  ]),
);

export const layer = HostService.layer.pipe(
  Layer.provide(HostServiceConfig.layer),
  Layer.provide(ProcessRunner.layer),
  Layer.provide(FetchHttpClient.layer),
);
