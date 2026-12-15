import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import packageJson from "../../package.json" with { type: "json" };
import {
  decodeServicePreflightResult,
  type ServicePreflightResult,
} from "../jones/cloud/servicePreflightResult.ts";
import { jonesMigrationEntries } from "../jones/persistence/JonesMigrations.ts";
import { readMigrationPlan, type MigrationPlanResult } from "../jones/updates/migrationPlan.ts";
import { recordedMigrations } from "../persistence/databaseMigrationHead.ts";
import { checkMigrationHistory, migrationManifest } from "../persistence/Migrations.ts";
import type * as ProcessRunner from "../processRunner.ts";
import {
  pinnedRuntimeCommand,
  PinnedRuntimeInstallError,
  type PinnedRuntimePaths,
  PinnedRuntimePreflightBlockedError,
} from "./pinnedRuntime.ts";
import {
  compareExactServiceVersions,
  isSupportedLauncherProtocol,
  SERVICE_LAUNCHER_PROTOCOL,
  type SupportedLauncherProtocol,
} from "./serviceProtocol.ts";

// A staged runtime's cold start can take over a minute on a loaded, swapping host.
const PREFLIGHT_TIMEOUT = Duration.minutes(3);
const decodePreflightJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

// The launcher decodes output without importing this module's migration graph.
export {
  decodeServicePreflightResult,
  qualifiedServicePreflightFailure,
  type ServicePreflightResult,
} from "../jones/cloud/servicePreflightResult.ts";

export function runServicePreflight(input: {
  readonly databasePath: string;
  readonly launcherProtocol: number;
  readonly version?: string;
  readonly startupGateProtocol?: 1;
  readonly qualifiedRecoveryProtocol?: 1;
  readonly migrationPlanResult?: MigrationPlanResult;
}): ServicePreflightResult {
  const version = input.version ?? packageJson.version;
  const { launcherProtocol } = input;
  if (
    !isSupportedLauncherProtocol(launcherProtocol) ||
    (launcherProtocol !== SERVICE_LAUNCHER_PROTOCOL &&
      (input.startupGateProtocol !== undefined || input.qualifiedRecoveryProtocol !== undefined))
  ) {
    return {
      status: "blocked",
      version,
      // A stale `t3` earlier on PATH (an old npm/nvm global) makes `t3 service install`
      // reinstall itself and report success, so name the exact install and the path check.
      reason: [
        `The installed service launcher speaks protocol ${launcherProtocol}, but t3@${version} requires protocol ${SERVICE_LAUNCHER_PROTOCOL}.`,
        `On the server machine, install this exact CLI: \`curl -fsSL https://t3.codes/install.sh | T3CODE_VERSION=${version} sh\`.`,
        `Check that \`t3 --version\` prints ${version} and that \`which -a t3\` lists no older t3 (such as an npm or nvm install) first, then run \`~/.local/bin/t3 service install\` (the installer's default path).`,
        "Updating the desktop app does not update this CLI, and `t3 service update` only repairs the service with whichever CLI runs it.",
      ].join(" "),
    };
  }

  const recorded = recordedMigrations(input.databasePath);
  if (recorded === null) {
    return {
      status: "blocked",
      version,
      reason: `Could not read this database to confirm t3@${version} supports it.`,
    };
  }
  if ("message" in recorded) return { status: "blocked", version, reason: recorded.message };
  const { reason } = checkMigrationHistory(recorded);
  if (reason) return { status: "blocked", version, reason };

  const plan = readMigrationPlan({
    databasePath: input.databasePath,
    upstream: migrationManifest,
    jones: jonesMigrationEntries.map(([id, name]) => [id, name] as const),
  });
  if (plan.status === "blocked") {
    return { status: "blocked", version, reason: plan.reason };
  }
  if (input.migrationPlanResult?.status === "blocked") {
    return { status: "blocked", version, reason: input.migrationPlanResult.reason };
  }
  return {
    status: "ready",
    version,
    launcherProtocol,
    ...(input.migrationPlanResult?.status === "ready"
      ? { migrationPlan: input.migrationPlanResult.migrationPlan }
      : {}),
    ...(input.startupGateProtocol === undefined
      ? {}
      : { startupGateProtocol: input.startupGateProtocol }),
    ...(input.qualifiedRecoveryProtocol === undefined
      ? {}
      : { qualifiedRecoveryProtocol: input.qualifiedRecoveryProtocol }),
  };
}

/** Asks a staged runtime whether it can run on this database under this launcher protocol. */
export const runStagedServicePreflight = Effect.fn("cloud.service_preflight.run_staged")(
  function* (input: {
    readonly runner: ProcessRunner.ProcessRunner["Service"];
    readonly runtime: PinnedRuntimePaths;
    readonly targetVersion: string;
    readonly databasePath: string;
    readonly launcherProtocol?: SupportedLauncherProtocol;
  }) {
    // Local installs bring their own launcher. Older builds may predate protocol 4,
    // but every stable release since 0.0.43 accepts 3.
    const launcherProtocol =
      input.launcherProtocol ??
      (compareExactServiceVersions(input.targetVersion, packageJson.version) < 0
        ? 3
        : SERVICE_LAUNCHER_PROTOCOL);
    const step = "running the staged service preflight";
    const command = pinnedRuntimeCommand(input.runtime);
    const result = yield* input.runner
      .run({
        command: command.command,
        args: [
          ...command.args,
          "__service-preflight",
          "--database-path",
          input.databasePath,
          "--launcher-protocol",
          String(launcherProtocol),
        ],
        timeout: PREFLIGHT_TIMEOUT,
      })
      .pipe(Effect.mapError((cause) => new PinnedRuntimeInstallError({ step, cause })));
    if (result.code !== 0) {
      return yield* new PinnedRuntimeInstallError({
        step,
        exitCode: Number(result.code),
        stdoutLength: result.stdout.length,
        stderrLength: result.stderr.length,
      });
    }
    const parsed = yield* decodePreflightJson(result.stdout.trim()).pipe(
      Effect.mapError(
        (cause) =>
          new PinnedRuntimeInstallError({ step: "decoding the staged service preflight", cause }),
      ),
    );
    const preflight = decodeServicePreflightResult(parsed, launcherProtocol);
    if (preflight === undefined || preflight.version !== input.targetVersion) {
      return yield* new PinnedRuntimeInstallError({
        step: "verifying the staged service preflight",
      });
    }
    if (preflight.status === "blocked") {
      return yield* new PinnedRuntimePreflightBlockedError({
        version: input.targetVersion,
        reason: preflight.reason,
      });
    }
  },
);
