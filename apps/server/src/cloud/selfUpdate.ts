import * as Clock from "effect/Clock";
import {
  QUALIFIED_RECOVERY_PROTOCOL,
  RECOVERED_QUALIFIED_STAGE_PROTOCOL,
  stagedRuntimeDirectory,
  type StagedQualifiedRuntime,
} from "../jones/cloud/qualifiedRuntime.ts";
export { withRunningThreadContinuation } from "../jones/updateContinuity/Runtime.ts";
// Qualified Install delegates to the Node-only launcher boundary; staging runs off-process.
import { DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE } from "@t3tools/contracts/desktopBootstrap";
import type { ServerSelfUpdateCapability } from "@t3tools/contracts/environment";
import {
  ServerSelfUpdateError,
  type ServerSelfUpdateInput,
  type ServerSelfUpdateProgressEvent,
  type ServerSelfUpdateProgressStage,
  type ServerSelfUpdateResult,
} from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";

import {
  CLI_RELEASE_BASE_URL_ENV,
  cliReleaseChannelOf,
  crossesReleaseTrack,
} from "@t3tools/shared/cliRelease";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { resolveMirrorVersion, resolveNewestVersion } from "../cli/update.ts";
import * as ServerConfig from "../config.ts";
import * as DesktopAppUpdate from "../desktopUpdate/DesktopAppUpdate.ts";
import * as DesktopUpdateMarker from "../desktopUpdate/DesktopUpdateMarker.ts";
import { databaseMigrationHead } from "../persistence/databaseMigrationHead.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { managedUpdateMirror, managedUpdateRefusal } from "../policy/managedUpdates.ts";
import * as ProcessRunner from "../processRunner.ts";
import { forkParked } from "../serverActivation.ts";
import {
  ensurePinnedRuntimeInstalled,
  isUnpublishedRelease,
  pinnedRuntimeCommand,
  PinnedRuntimeInstallError,
  pinnedRuntimePaths,
  PinnedRuntimePreflightBlockedError,
  prunePinnedRuntimes,
  verifyPinnedRuntimeProvenance,
} from "./pinnedRuntime.ts";
import { readAlwaysOn } from "./alwaysOn.ts";
import { bootServiceProgramOf, bootServiceUnitPath } from "./bootService.ts";
import {
  decodeServicePreflightResult,
  qualifiedServicePreflightFailure,
} from "./servicePreflight.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";
import {
  compareExactServiceVersions,
  decodeServiceUnit,
  isExactServiceVersion,
  SERVICE_LAUNCHER_PROTOCOL,
} from "./serviceProtocol.ts";
import * as Duration from "effect/Duration";

export type QualifiedStageVerifier = (input: {
  readonly stagedHandle: string;
  readonly activeVersion: string;
  readonly signal: AbortSignal;
}) => Promise<StagedQualifiedRuntime>;

const decodePreflightJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

// A staged runtime's cold start can take over a minute on a loaded, swapping host.
const PREFLIGHT_TIMEOUT = Duration.minutes(3);

const isPreflightBlocked = Schema.is(PinnedRuntimePreflightBlockedError);

export function resolveServerSelfUpdateCapability(input: {
  readonly desktopManaged: boolean;
  readonly launcherManaged: boolean;
}): ServerSelfUpdateCapability | null {
  if (input.desktopManaged) return "desktop-managed" as const;
  return input.launcherManaged ? ("boot-service" as const) : null;
}

export class ServerSelfUpdate extends Context.Service<
  ServerSelfUpdate,
  {
    readonly update: (
      input: ServerSelfUpdateInput,
      reportProgress?: (
        stage: ServerSelfUpdateProgressStage,
      ) => Effect.Effect<void, ServerSelfUpdateError>,
      onHandoffAccepted?: () => Effect.Effect<void>,
    ) => Effect.Effect<ServerSelfUpdateResult, ServerSelfUpdateError>;
    readonly installQualified?: (
      input: {
        readonly stagedHandle: string;
        readonly continueRunningThreads?: boolean;
        readonly operationId?: string;
        readonly verifyStaged: QualifiedStageVerifier;
      },
      onHandoffAccepted?: () => Effect.Effect<void>,
      onPrepared?: (staged: StagedQualifiedRuntime) => Effect.Effect<void, ServerSelfUpdateError>,
      reportStep?: (
        step: "marking" | "verifying" | "preflight" | "capturing" | "handoff",
      ) => Effect.Effect<void>,
      onPreparationRefused?: () => Effect.Effect<void>,
    ) => Effect.Effect<ServerSelfUpdateResult, ServerSelfUpdateError>;
    readonly commitDesktopUpdate: (
      requestId: string,
      onHandoffAccepted?: () => Effect.Effect<void>,
    ) => Effect.Effect<never, ServerSelfUpdateError>;
  }
>()("t3/cloud/selfUpdate/ServerSelfUpdate") {}

/**
 * A server starting from the runtime its launcher settled on means runtimes left by earlier
 * updates can go. The boot service says so through its IPC context. The SSH launcher and the
 * install script's `t3` start this home's pinned runtime directly, without one.
 */
export const pruneRuntimes = Effect.fn("cloud.server_self_update.prune")(function* (input: {
  readonly baseDir: string;
  readonly managed: boolean;
  readonly staged?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const executablePath = yield* HostProcess.ExecutablePath;
  const { entryPath } = pinnedRuntimePaths(path, input.baseDir, packageJson.version, platform);
  // The executable path is resolved, so it names the real path of a symlinked T3 home.
  const realEntryPath = yield* fs.realPath(entryPath).pipe(Effect.orElseSucceed(() => entryPath));
  if (!input.managed && executablePath !== entryPath && executablePath !== realEntryPath) {
    return [];
  }
  const unitPath = yield* bootServiceUnitPath();
  // A stopped service's unit still names the launcher runtime it will start.
  const unit =
    unitPath === undefined
      ? Option.none<string>()
      : yield* fs.readFile(unitPath).pipe(Effect.map(decodeServiceUnit), Effect.option);
  const program = Option.flatMapNullishOr(unit, bootServiceProgramOf);
  // The unit may name it through another spelling of a symlinked T3 home.
  const references = Option.isNone(program)
    ? []
    : [
        program.value,
        yield* fs.realPath(program.value).pipe(Effect.orElseSucceed(() => program.value)),
      ];
  const removed = yield* prunePinnedRuntimes({
    baseDir: input.baseDir,
    keep: input.staged === undefined ? [packageJson.version] : [packageJson.version, input.staged],
    ...(input.managed && input.staged === undefined
      ? { preserveUpdateFor: packageJson.version }
      : {}),
    references,
  });
  if (removed.length > 0) {
    yield* Effect.logInfo("Removed unused t3 runtimes.", { versions: removed });
  }
  return removed;
});

/** The client checks this when planning; the host checks again because its database may have
 * moved on since (another client updated it). Stable and Nightly each build their own commits,
 * so crossing tracks needs the target release to know every migration this database holds. */
export function trackSwitchBlockReason(input: {
  readonly serverVersion: string;
  readonly targetVersion: string;
  readonly targetDatabaseMigration: number | undefined;
  /** Read only for a crossing; undefined when the database cannot be read. */
  readonly databaseMigration: () => number | undefined;
}): string | null {
  if (!crossesReleaseTrack(input.serverVersion, input.targetVersion)) return null;
  const databaseMigration = input.databaseMigration();
  if (input.targetDatabaseMigration === undefined || databaseMigration === undefined) {
    return `Cannot confirm this database works with t3@${input.targetVersion}. Switch tracks from Settings → About → Update track, which checks it first.`;
  }
  return input.targetDatabaseMigration < databaseMigration
    ? `This database has changes t3@${input.targetVersion} does not support yet; it stays on this release.`
    : null;
}

const timedQualifiedStep = Effect.fn("ServerSelfUpdate.timedQualifiedStep")(function* <A, E, R>(
  step: string,
  operationId: string | undefined,
  effect: Effect.Effect<A, E, R>,
) {
  const started = yield* Clock.currentTimeMillis;
  return yield* effect.pipe(
    Effect.ensuring(
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((completed) =>
          Effect.logInfo("Qualified installation timing", {
            operationId,
            step,
            durationMs: completed - started,
          }),
        ),
      ),
    ),
  );
});

/** The deadline owns preparation only; launcher handoff can have an uncertain external effect. */
export function runQualifiedInstallPhases<A, B, R, R2>(input: {
  readonly prepare: Effect.Effect<A, ServerSelfUpdateError, R>;
  readonly handoff: (prepared: A) => Effect.Effect<B, ServerSelfUpdateError, R2>;
  readonly onPreparationRefused?: () => Effect.Effect<void>;
}): Effect.Effect<B, ServerSelfUpdateError, R | R2> {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const prepared = yield* restore(
        input.prepare.pipe(
          Effect.timeoutOrElse({
            duration: Duration.minutes(20),
            orElse: () =>
              Effect.fail(
                new ServerSelfUpdateError({
                  reason:
                    "Installation preparation timed out after 20 minutes; the launcher was not contacted. Retry Install.",
                }),
              ),
          }),
        ),
      ).pipe(Effect.onError(() => input.onPreparationRefused?.() ?? Effect.void));
      return yield* input.handoff(prepared);
    }),
  );
}

export const make = Effect.fn("cloud.server_self_update.make")(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const desktopAppUpdate = yield* DesktopAppUpdate.DesktopAppUpdate;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
  const runner = yield* ProcessRunner.ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const httpClient = yield* HttpClient.HttpClient;
  const mirror = managedUpdateMirror(policy.document);
  const releaseBaseUrl =
    mirror?.feedUrl ??
    Option.getOrUndefined(yield* Config.String(CLI_RELEASE_BASE_URL_ENV).pipe(Config.option));
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const installing = yield* Ref.make(false);

  yield* pruneRuntimes({ baseDir: serverConfig.baseDir, managed: launcher.managed }).pipe(
    Effect.forkScoped,
  );

  const capability: ServerSelfUpdateCapability | null =
    serverConfig.mode === "desktop" ? "desktop-managed" : launcher.managed ? "boot-service" : null;
  const failWith = (reason: string, cause?: unknown) =>
    cause === undefined
      ? new ServerSelfUpdateError({ reason })
      : new ServerSelfUpdateError({ reason, cause });

  const crossesTrackUnsafely = (input: ServerSelfUpdateInput) =>
    trackSwitchBlockReason({
      serverVersion: packageJson.version,
      targetVersion: input.targetVersion,
      targetDatabaseMigration: input.targetDatabaseMigration,
      databaseMigration: () => databaseMigrationHead(serverConfig.dbPath),
    });

  const update: ServerSelfUpdate["Service"]["update"] = Effect.fn(
    "cloud.server_self_update.update",
  )(function* (input, reportProgress = () => Effect.void, onHandoffAccepted = () => Effect.void) {
    const policyRefusal = managedUpdateRefusal(
      policy.document,
      capability === "boot-service" ? cliReleaseChannelOf(input.targetVersion.trim()) : undefined,
    );
    if (policyRefusal !== undefined) {
      return yield* failWith(policyRefusal);
    }
    if (capability === "desktop-managed") {
      const unsafeCrossing = input.channel === undefined ? null : crossesTrackUnsafely(input);
      if (unsafeCrossing !== null) return yield* failWith(unsafeCrossing);
      if (desktopAppUpdate.available) {
        return yield* desktopAppUpdate.run(reportProgress, {
          targetVersion: input.targetVersion,
          ...(input.channel === undefined ? {} : { channel: input.channel }),
        });
      }
      return yield* failWith(
        "This server is managed by the T3 Code desktop app on its machine; update the desktop app to update it.",
      );
    }
    // The target must accept the launcher that will run it, which can be older than this server.
    const launcherProtocol = launcher.protocol;
    if (capability === null || launcherProtocol === undefined) {
      return yield* failWith(
        "Remote updates require the T3 Code background service. Run `t3 service install` on the server machine.",
      );
    }

    const unsafeCrossing = crossesTrackUnsafely(input);
    if (unsafeCrossing !== null) return yield* failWith(unsafeCrossing);
    const targetVersion = input.targetVersion.trim();
    if (targetVersion.includes("-preview.") || launcher.currentVersion?.includes("-preview.")) {
      return yield* failWith(
        "Jones main previews require qualified Download staging and a separate explicit Install action.",
      );
    }
    if (!isExactServiceVersion(targetVersion)) {
      return yield* failWith(`'${targetVersion}' is not an exact t3 version.`);
    }
    // The pinned runtime lock serializes preparation. A click can wait for staging, but only
    // one request may hand off to the launcher.
    const stageOnly = input.stageOnly === true;
    if (yield* stageOnly ? Ref.get(installing) : Ref.getAndSet(installing, true)) {
      return yield* failWith("A server update is already in progress.");
    }

    return yield* Effect.gen(function* () {
      yield* reportProgress("downloading");
      const paths = yield* ensurePinnedRuntimeInstalled({
        baseDir: serverConfig.baseDir,
        version: targetVersion,
        fs,
        path,
        runner,
        httpClient,
        platform,
        arch,
        releaseBaseUrl,
        requirePublishedRelease: mirror !== undefined,
        validate: (runtime) => {
          // A deferred install must be able to verify the published runtime again.
          const verifyStaged =
            input.stageOnly === true
              ? verifyPinnedRuntimeProvenance({
                  fs,
                  path,
                  version: targetVersion,
                  platform,
                  arch,
                  paths: runtime,
                }).pipe(
                  Effect.mapError(
                    (cause) =>
                      new PinnedRuntimePreflightBlockedError({
                        version: targetVersion,
                        reason: cause.message,
                      }),
                  ),
                )
              : Effect.void;
          return verifyStaged.pipe(
            Effect.andThen(
              runner
                .run({
                  command: pinnedRuntimeCommand(runtime).command,
                  args: [
                    ...pinnedRuntimeCommand(runtime).args,
                    "__service-preflight",
                    "--database-path",
                    serverConfig.dbPath,
                    "--launcher-protocol",
                    String(launcherProtocol),
                  ],
                  timeout: PREFLIGHT_TIMEOUT,
                })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new PinnedRuntimeInstallError({
                        step: "running the staged service preflight",
                        cause,
                      }),
                  ),
                ),
            ),
            Effect.flatMap(
              (
                result,
              ): Effect.Effect<
                void,
                PinnedRuntimeInstallError | PinnedRuntimePreflightBlockedError
              > => {
                if (result.code !== 0) {
                  return Effect.fail(
                    new PinnedRuntimeInstallError({
                      step: "running the staged service preflight",
                      exitCode: Number(result.code),
                      stdoutLength: result.stdout.length,
                      stderrLength: result.stderr.length,
                    }),
                  );
                }
                let parsed: unknown;
                try {
                  parsed = JSON.parse(result.stdout.trim());
                } catch (cause) {
                  return Effect.fail(
                    new PinnedRuntimeInstallError({
                      step: "decoding the staged service preflight",
                      cause,
                    }),
                  );
                }
                const preflight = decodeServicePreflightResult(parsed, launcherProtocol);
                if (preflight === undefined || preflight.version !== targetVersion) {
                  return Effect.fail(
                    new PinnedRuntimeInstallError({
                      step: "verifying the staged service preflight",
                    }),
                  );
                }
                return preflight.status === "ready"
                  ? Effect.void
                  : Effect.fail(
                      new PinnedRuntimePreflightBlockedError({
                        version: targetVersion,
                        reason: preflight.reason,
                      }),
                    );
              },
            ),
          );
        },
      }).pipe(
        Effect.mapError((error) => {
          if (error._tag === "PinnedRuntimePreflightBlockedError") {
            return failWith(error.reason, error);
          }
          if (error._tag === "JonesRuntimePolicyError") {
            return failWith(error.message, error);
          }
          if (mirror !== undefined && isUnpublishedRelease(error)) {
            return failWith(
              `${mirror.organization}'s update mirror has no t3@${targetVersion} for this machine.`,
              error,
            );
          }
          const downloadFailure = [
            error.httpStatus === undefined ? undefined : `HTTP ${error.httpStatus}`,
            error.downloadHost === undefined ? undefined : `from ${error.downloadHost}`,
          ]
            .filter((part) => part !== undefined)
            .join(" ");
          return failWith(
            `Could not prepare t3@${targetVersion} while ${error.step}${downloadFailure ? ` (${downloadFailure})` : ""}.`,
            error,
          );
        }),
      );

      if (stageOnly) {
        return { targetVersion, method: "boot-service" as const };
      }
      yield* reportProgress("installing");
      const updateId = yield* Effect.uninterruptible(
        launcher.requestUpdate({ targetVersion, dbPath: serverConfig.dbPath }).pipe(
          Effect.mapError((error) =>
            failWith(
              error._tag === "ServiceLauncherRejectedError"
                ? error.reason
                : "Could not ask the service launcher to activate the prepared update.",
              error,
            ),
          ),
          // The launcher stops this server next; one from before its serving lock holds nothing
          // until the new server starts, so this marker is what an SSH launch waits on.
          Effect.tap(() =>
            DesktopUpdateMarker.publish(
              path.join(serverConfig.baseDir, "runtime", DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE),
            ).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.ignore({ log: true })),
          ),
          Effect.tap(() => onHandoffAccepted()),
        ),
      );

      yield* Effect.logInfo("Server update prepared; handing off to the service launcher.", {
        updateId,
        targetVersion,
        runtimePath: paths.entryPath,
      });
      return { targetVersion, method: "boot-service" as const, updateId };
    }).pipe(Effect.onError(() => (stageOnly ? Effect.void : Ref.set(installing, false))));
  });

  const requireQualifiedLauncher = () => {
    if (
      capability !== "boot-service" ||
      launcher.qualifiedUpdates !== true ||
      launcher.currentVersion === undefined
    ) {
      throw new Error(
        "bootstrap-required: This host needs a qualified Jones runtime and launcher before installing Actions artifacts.",
      );
    }
    return launcher.currentVersion;
  };
  const validateQualifiedCandidate = Effect.fn("ServerSelfUpdate.validateQualifiedCandidate")(
    function* (
      entryPath: string,
      databasePath: string,
      version: string,
      requiredQualifiedRecoveryProtocol?: 1,
    ) {
      const result = yield* runner
        .run({
          command: entryPath,
          args: [
            "__service-preflight",
            "--database-path",
            databasePath,
            "--launcher-protocol",
            String(SERVICE_LAUNCHER_PROTOCOL),
          ],
          timeout: PREFLIGHT_TIMEOUT,
        })
        .pipe(
          Effect.mapError((cause) =>
            failWith(
              "startup-gate-unavailable: Could not preflight the qualified candidate.",
              cause,
            ),
          ),
        );
      if (result.timedOut || result.stdoutTruncated || result.stdoutInvalidUtf8)
        return yield* failWith(
          "startup-gate-unavailable: The candidate preflight response was incomplete.",
        );
      const reason = qualifiedServicePreflightFailure({
        code: result.code,
        stdout: result.stdout,
        version,
        ...(requiredQualifiedRecoveryProtocol === undefined
          ? {}
          : { requiredQualifiedRecoveryProtocol }),
      });
      if (reason !== undefined) return yield* failWith(reason);
      const parsed = yield* decodePreflightJson(result.stdout.trim()).pipe(
        Effect.mapError((cause) =>
          failWith(
            "startup-gate-unavailable: The candidate returned an invalid service preflight.",
            cause,
          ),
        ),
      );
      const decoded = decodeServicePreflightResult(parsed);
      return decoded?.status === "ready" ? decoded.migrationPlan : undefined;
    },
  );
  const installQualified: NonNullable<ServerSelfUpdate["Service"]["installQualified"]> = (
    input,
    onHandoffAccepted = () => Effect.void,
    onPrepared = () => Effect.void,
    reportStep = () => Effect.void,
    onPreparationRefused = () => Effect.void,
  ) =>
    runQualifiedInstallPhases({
      onPreparationRefused,
      prepare: Effect.gen(function* () {
        yield* reportStep("verifying");
        const staged = yield* timedQualifiedStep(
          "verifying",
          input.operationId,
          Effect.tryPromise({
            try: (signal) =>
              input.verifyStaged({
                stagedHandle: input.stagedHandle,
                activeVersion: requireQualifiedLauncher(),
                signal,
              }),
            catch: (cause) =>
              failWith(
                cause instanceof Error ? cause.message : "The staged update binding is invalid.",
                cause,
              ),
          }),
        );
        if (
          staged.protocol === RECOVERED_QUALIFIED_STAGE_PROTOCOL &&
          launcher.qualifiedRecovery !== true
        )
          return yield* failWith(
            "bootstrap-required: The launcher cannot activate historical enrollment receipts. Refresh it on this host first.",
          );
        if (staged.privateStage === true && launcher.qualifiedPrivateStaging !== true)
          return yield* failWith(
            "bootstrap-required: The launcher cannot activate private stages. Refresh it on this host first.",
          );
        const actualDatabase = yield* fs
          .realPath(serverConfig.dbPath)
          .pipe(
            Effect.mapError((cause) => failWith("Could not bind the running database.", cause)),
          );
        if (staged.binding.dbPath !== actualDatabase)
          return yield* failWith("The staged update belongs to a different running database.");
        yield* reportStep("preflight");
        yield* timedQualifiedStep(
          "preflight",
          input.operationId,
          Effect.tryPromise({
            try: () => stagedRuntimeDirectory(staged),
            catch: (cause) => failWith("Could not resolve the verified staged runtime.", cause),
          }).pipe(
            Effect.flatMap((directory) =>
              validateQualifiedCandidate(
                path.join(directory, "t3"),
                staged.binding.dbPath,
                staged.receipt.version,
                staged.protocol === RECOVERED_QUALIFIED_STAGE_PROTOCOL
                  ? QUALIFIED_RECOVERY_PROTOCOL
                  : undefined,
              ),
            ),
          ),
        );
        yield* reportStep("capturing");
        yield* timedQualifiedStep("capturing", input.operationId, onPrepared(staged));
        return staged;
      }),
      handoff: Effect.fn("ServerSelfUpdate.handoffQualified")(function* (
        staged: StagedQualifiedRuntime,
      ) {
        yield* reportStep("handoff");
        const updateId = yield* timedQualifiedStep(
          "handoff",
          input.operationId,
          launcher
            .requestUpdate({
              targetVersion: staged.receipt.version,
              dbPath: staged.binding.dbPath,
              stagedHandle: staged.stagedHandle,
              ...(staged.protocol === RECOVERED_QUALIFIED_STAGE_PROTOCOL
                ? { qualifiedRecoveryProtocol: QUALIFIED_RECOVERY_PROTOCOL }
                : {}),
              ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
            })
            .pipe(
              Effect.mapError((cause) => failWith(cause.message, cause)),
              Effect.tap(() => onHandoffAccepted()),
            ),
        );
        return {
          targetVersion: staged.receipt.version,
          method: "boot-service" as const,
          updateId,
        };
      }),
    });

  const channel = cliReleaseChannelOf(packageJson.version);
  if (
    capability === "boot-service" &&
    launcher.protocol !== undefined &&
    serverConfig.devUrl === undefined &&
    channel !== "preview" &&
    managedUpdateRefusal(policy.document, channel) === undefined
  ) {
    let staged: string | undefined;
    // A refused runtime is deleted, so staging it again would download it every hour.
    let refused: string | undefined;
    const stageLatest = Effect.fn("cloud.server_self_update.stage_latest")(function* () {
      if ((yield* readAlwaysOn(secrets)) !== true) return;
      if (yield* Ref.get(installing)) return;
      const targetVersion = yield* mirror === undefined
        ? resolveNewestVersion(channel)
        : resolveMirrorVersion(mirror, channel);
      if (
        !isExactServiceVersion(targetVersion) ||
        targetVersion === refused ||
        compareExactServiceVersions(targetVersion, staged ?? packageJson.version) <= 0
      )
        return;
      yield* update({ targetVersion, stageOnly: true }).pipe(
        Effect.tapError((error) =>
          Effect.sync(() => {
            if (isPreflightBlocked(error.cause)) refused = targetVersion;
          }),
        ),
      );
      staged = targetVersion;
      yield* Effect.logInfo("Server update ready to install.", { targetVersion });
      // A long-running nightly service can see many releases between restarts.
      if (!(yield* Ref.get(installing))) {
        yield* pruneRuntimes({ baseDir: serverConfig.baseDir, managed: true, staged });
      }
    });
    yield* forkParked(
      stageLatest().pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not stage a server update.", { reason: error.message }),
        ),
        Effect.repeat(Schedule.spaced("1 hour")),
        Effect.delay("1 minute"),
      ),
    );
  }

  return ServerSelfUpdate.of({
    update,
    installQualified,
    commitDesktopUpdate: Effect.fn("ServerSelfUpdate.commitDesktopUpdate")(
      function (requestId, onHandoffAccepted) {
        return desktopAppUpdate.commit(requestId, onHandoffAccepted);
      },
    ),
  });
});

export const layer = Layer.effect(ServerSelfUpdate, make()).pipe(
  Layer.provide(ProcessRunner.layer),
);

// The update outlives client sockets; progress offers to a closed queue are ignored.
export const updateProgressStream = (
  selfUpdate: ServerSelfUpdate["Service"],
  input: ServerSelfUpdateInput,
) =>
  Stream.callback<ServerSelfUpdateProgressEvent, ServerSelfUpdateError>((queue) => {
    const offer = (event: ServerSelfUpdateProgressEvent) =>
      Queue.offer(queue, event).pipe(Effect.ignore);

    return selfUpdate
      .update(input, (stage) => offer({ type: "progress", stage }))
      .pipe(
        Effect.flatMap((result) => offer({ type: "complete", result })),
        Effect.catchTags({
          ServerSelfUpdateError: (error) => Queue.fail(queue, error).pipe(Effect.ignore),
        }),
        Effect.andThen(Queue.end(queue).pipe(Effect.ignore)),
        Effect.forkDetach,
      );
  });
