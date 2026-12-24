import type {
  ServiceUpdateRetirement,
  ServiceUpdateReconciliationRequest,
  ServiceUpdateReconciliationResult,
} from "./serviceProtocol.ts";
import type { MigrationPlan } from "../jones/updates/migrationPlan.ts";
import type { ServerSelfUpdateOutcome } from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as UpdateAdmission from "../jones/updates/UpdateAdmissionFence.ts";
import { guardFollowerLauncher } from "../jones/fleetUpdates/launcherAdmission.ts";
import { isAutomaticActivationWithdrawn } from "../jones/updates/followerPolicy.ts";

import packageJson from "../../package.json" with { type: "json" };
import * as DatabaseMigrationProgress from "../persistence/DatabaseMigrationProgress.ts";
import { boundServiceLog, SERVICE_LOG_CHECK_INTERVAL_MS } from "../serviceLauncher.ts";
import { bootServiceUnitPath } from "./bootService.ts";
import {
  generatedWindowsShimTarget,
  isVersionExecutable,
  launcherOwnsVersionsDir,
  pinnedRuntimePaths,
  pinnedRuntimeVersionsDir,
  readPosixLauncherTarget,
  writePosixLauncher,
} from "./pinnedRuntime.ts";
import {
  assertQualifiedTrialBinding,
  assertQualifiedResumeUnreserved,
  makeQualifiedTrialReceipt,
  reserveQualifiedResume,
  sameQualifiedTrialIdentity,
  type QualifiedTrialReceipt,
  type QualifiedTrialRuntimeWitness,
} from "../jones/cloud/qualifiedStartup.ts";
import {
  decodeServiceLauncherContext,
  decodeServiceLauncherParentMessage,
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_UNIT_ENV,
  serviceUnitLogPathOf,
  type ServiceLauncherChildMessage,
  type ServiceLauncherParentMessage,
  type SupportedLauncherProtocol,
} from "./serviceProtocol.ts";
import { RESTORE_OOMD_WATCH_SCRIPT } from "./userManagerOom.ts";

export class ServiceLauncherClientError extends Schema.TaggedError<ServiceLauncherClientError>()(
  "ServiceLauncherClientError",
  {
    operation: Schema.Literals([
      "decode-context",
      "version-mismatch",
      "unmanaged",
      "send",
      "disconnect",
      "timeout",
      "qualified-proof",
      "qualified-replay",
      "qualified-reservation",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.operation) {
      case "decode-context":
        return "The service launcher supplied invalid startup context.";
      case "version-mismatch":
        return "The service launcher started a different t3 version.";
      case "unmanaged":
        return "This server is not managed by the launcher.";
      case "send":
        return "Could not send a request to the service launcher.";
      case "disconnect":
        return "The service launcher disconnected before acknowledging the request.";
      case "timeout":
        return "The service launcher did not respond within 30 seconds.";
      case "qualified-proof":
        return "The qualified startup identity or grant is missing, unsupported, or mismatched.";
      case "qualified-replay":
        return "Qualified startup already attempted a handoff; reconciliation is required.";
      case "qualified-reservation":
        return "Qualified startup resume reservation requires reconciliation.";
    }
  }
}

export class ServiceLauncherRejectedError extends Schema.TaggedError<ServiceLauncherRejectedError>()(
  "ServiceLauncherRejectedError",
  {
    targetVersion: Schema.String,
    reason: Schema.String,
    /** Set only when the native launcher explicitly rejected this exact request. */
    operationId: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export const isServiceLauncherRejected = Schema.is(ServiceLauncherRejectedError);
const isUpdateAdmissionBusy = Schema.is(UpdateAdmission.UpdateAdmissionBusy);

interface ServiceLauncherProcess {
  readonly connected: boolean;
  readonly send: (
    message: ServiceLauncherChildMessage,
    callback?: (error: Error | null) => void,
  ) => boolean;
  readonly on: (
    event: "message" | "disconnect",
    listener: (...args: ReadonlyArray<unknown>) => void,
  ) => void;
  readonly off: (
    event: "message" | "disconnect",
    listener: (...args: ReadonlyArray<unknown>) => void,
  ) => void;
}

export const ServiceLauncherHostProcess = Context.Reference<ServiceLauncherProcess>(
  "t3/cloud/serviceLauncherHostProcess",
  {
    defaultValue: () => ({
      get connected() {
        return process.connected && process.send !== undefined;
      },
      send: (message, callback) => {
        if (process.send === undefined) return false;
        return callback === undefined ? process.send(message) : process.send(message, callback);
      },
      on: (event, listener) => {
        process.on(event, listener);
      },
      off: (event, listener) => {
        process.off(event, listener);
      },
    }),
  },
);

export class ServiceLauncherClient extends Context.Service<
  ServiceLauncherClient,
  {
    readonly managed: boolean;
    /** The supervising launcher's protocol. A remote update never replaces the launcher,
        so it can be older than this runtime's own. */
    readonly protocol: SupportedLauncherProtocol | undefined;
    readonly requiresQualifiedTrialGate: boolean;
    readonly prepareQualifiedTrial: (
      witness: QualifiedTrialRuntimeWitness,
    ) => Effect.Effect<ServerSelfUpdateOutcome, ServiceLauncherClientError>;
    readonly qualifiedUpdates?: boolean;
    readonly qualifiedPrivateStaging?: boolean;
    readonly qualifiedStaging?: boolean;
    readonly qualifiedRecovery?: boolean;
    readonly stateRecoveryPolicy?: boolean;
    readonly withStateRecoveryPolicy?: <A, E, R>(
      operationId: string,
      policy: "clone-required" | "clone-or-copy",
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | ServiceLauncherRejectedError, R>;
    readonly qualifiedOperations?: boolean;
    readonly qualifiedRetirement?: boolean;
    /** The launcher reports how a handoff ended from its durable operation receipts. */
    readonly qualifiedOutcomes?: boolean;
    readonly qualifiedSettlement?: boolean;
    readonly reconcileFailedUpdate?: (
      input: ServiceUpdateReconciliationRequest,
    ) => Effect.Effect<
      | ServiceUpdateReconciliationResult
      | { readonly result: "refused"; readonly reason: "capability-unsupported" },
      ServiceLauncherClientError
    >;
    readonly recordRetiredOperation?: (
      input: ServiceUpdateReconciliationRequest & { readonly retiredLocation: string },
    ) => Effect.Effect<
      | ServiceUpdateReconciliationResult
      | { readonly result: "refused"; readonly reason: "capability-unsupported" },
      ServiceLauncherClientError
    >;
    /**
     * Asks the launcher how the handoff of `operationId` ended, after every earlier request from
     * this server. `unknown`, or any failure, proves nothing.
     */
    readonly reconcileUpdate?: (operationId: string) => Effect.Effect<
      {
        readonly outcome: "accepted" | "rejected" | "unknown";
        readonly reason?: string;
      },
      ServiceLauncherClientError
    >;
    readonly retireUpdate?: (
      input: ServiceUpdateRetirement,
    ) => Effect.Effect<
      { readonly retired: boolean; readonly reason?: string },
      ServiceLauncherClientError
    >;
    readonly currentVersion?: string;
    readonly launcherVersion?: string;
    /** Last durable terminal result; reading it never sends a prepared IPC message. */
    readonly qualifiedStartupOutcome?: ServerSelfUpdateOutcome | undefined;
    readonly qualifiedUpdateMigrationPlan?: MigrationPlan | undefined;
    readonly requestUpdate: (input: {
      readonly targetVersion: string;
      readonly dbPath: string;
      readonly stagedHandle?: string;
      readonly operationId?: string;
      readonly qualifiedRecoveryProtocol?: 1;
      readonly stateRecovery?: "clone-required" | "clone-or-copy";
    }) => Effect.Effect<string, ServiceLauncherClientError | ServiceLauncherRejectedError>;
    /** Sent after HTTP, activation, command admission and the public ready event. */
    readonly markRuntimeReady?: Effect.Effect<void, ServiceLauncherClientError>;
    readonly requestLauncherHandoff?: Effect.Effect<
      "accepted" | "deferred" | "unavailable",
      ServiceLauncherClientError
    >;
    readonly prepareTrial: (input: {
      readonly baseDir: string;
    }) => Effect.Effect<ServerSelfUpdateOutcome | undefined, ServiceLauncherClientError>;
  }
>()("t3/cloud/serviceLauncherClient") {}

export const QualifiedTrialOperations = Context.Reference<{
  readonly receipt: typeof makeQualifiedTrialReceipt;
  readonly assertUnreserved: typeof assertQualifiedResumeUnreserved;
  readonly reserve: typeof reserveQualifiedResume;
}>("t3/cloud/serviceLauncherQualifiedTrialOperations", {
  defaultValue: () => ({
    receipt: makeQualifiedTrialReceipt,
    assertUnreserved: assertQualifiedResumeUnreserved,
    reserve: reserveQualifiedResume,
  }),
});

// Cancellation drains native publication before the startup finalizer can touch paired state.
const qualifiedOperation = <A>(
  operation: (signal: AbortSignal) => Promise<A>,
  failure: "qualified-proof" | "qualified-reservation",
) =>
  Effect.callback<A, ServiceLauncherClientError>((resume) => {
    const controller = new AbortController();
    const completion = Promise.resolve()
      .then(() => operation(controller.signal))
      .then(
        (result) => resume(Effect.succeed(result)),
        (cause) =>
          resume(Effect.fail(new ServiceLauncherClientError({ operation: failure, cause }))),
      );
    return Effect.promise(async () => {
      controller.abort();
      await completion;
    });
  });

const resolveStartup = Effect.fn("cloud.service_launcher_client.resolve_startup")(
  function* (options?: { readonly currentVersion?: string }) {
    const host = yield* ServiceLauncherHostProcess;
    const environment = yield* HostProcess.Environment;
    const currentVersion = options?.currentVersion ?? packageJson.version;
    // IPC channels are not inherited; without one, launcher context belongs to an ancestor.
    const rawContext = host.connected ? environment[SERVICE_LAUNCHER_CONTEXT_ENV] : undefined;
    const context = rawContext === undefined ? undefined : decodeServiceLauncherContext(rawContext);

    if (rawContext !== undefined && context === undefined) {
      return yield* new ServiceLauncherClientError({ operation: "decode-context" });
    }
    if (context !== undefined && context.childVersion !== currentVersion) {
      return yield* new ServiceLauncherClientError({ operation: "version-mismatch" });
    }

    const managed = context !== undefined;

    return { host, context, managed };
  },
);

export const resolveServiceLauncherMode = Effect.fn("cloud.service_launcher_client.resolve_mode")(
  function* () {
    const { managed } = yield* resolveStartup();
    return { managed };
  },
);

const repointWindowsShims = Effect.fn("cloud.service_launcher_client.repoint_windows_shims")(
  function* (input: { readonly baseDir: string; readonly targetVersion: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const environment = yield* HostProcess.Environment;
    const versionsDir = pinnedRuntimeVersionsDir(path, input.baseDir);
    const realVersionsDir = yield* fs
      .realPath(versionsDir)
      .pipe(Effect.orElseSucceed(() => versionsDir));
    const target = pinnedRuntimePaths(path, input.baseDir, input.targetVersion, "win32");
    const installBinDir =
      environment["T3CODE_INSTALL_BIN_DIR"] ||
      (environment["USERPROFILE"]
        ? path.join(environment["USERPROFILE"], ".local", "bin")
        : undefined);
    // The service does not see the installer's bin dir or PATH; the installer records its shim.
    const recorded = yield* fs
      .readFileString(path.join(path.dirname(versionsDir), "launchers"))
      .pipe(Effect.orElseSucceed(() => ""));
    const candidates = new Set(
      [
        ...(installBinDir === undefined ? [] : [path.join(installBinDir, "t3.cmd")]),
        ...(environment["PATH"] ?? environment["Path"] ?? "")
          .split(";")
          .filter((directory) => directory.trim().length > 0)
          .map((directory) => path.join(directory, "t3.cmd")),
        ...recorded.split(/\r?\n/).filter((shim) => path.basename(shim).toLowerCase() === "t3.cmd"),
      ]
        .filter((shim) => path.isAbsolute(shim))
        .map((shim) => path.resolve(shim)),
    );
    for (const shim of candidates) {
      yield* Effect.gen(function* () {
        const contents = yield* fs.readFileString(shim).pipe(Effect.option);
        if (Option.isNone(contents)) return;
        const current = generatedWindowsShimTarget(contents.value);
        if (current === undefined) return;
        // The installer may have reached the same T3 home through a junction.
        if (
          !isVersionExecutable(path, versionsDir, current) &&
          !isVersionExecutable(
            path,
            realVersionsDir,
            yield* fs.realPath(current).pipe(Effect.orElseSucceed(() => current)),
          )
        )
          return;
        yield* fs.writeFileString(shim, `@echo off\r\n"${target.entryPath}" %*`);
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.logWarning("Could not move the t3 command to the updated version", {
                launchedAs: shim,
                cause,
              }),
        ),
      );
    }
  },
);

export const repointLaunchers = Effect.fn("cloud.service_launcher_client.repoint_launchers")(
  function* (input: { readonly baseDir: string; readonly targetVersion: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const environment = yield* HostProcess.Environment;
    const platform = yield* HostProcess.Platform;
    if (platform === "win32") return yield* repointWindowsShims(input);
    if (platform !== "linux" && platform !== "darwin") return;
    const installBinDir =
      environment["T3CODE_INSTALL_BIN_DIR"] ||
      (environment["HOME"] ? path.join(environment["HOME"], ".local", "bin") : undefined);
    const candidates = new Set<string>();
    if (installBinDir !== undefined) candidates.add(path.join(installBinDir, "t3"));
    const searchPath = environment["PATH"] ?? "";
    const cwd = yield* HostProcess.WorkingDirectory;
    for (const directory of searchPath.split(":")) {
      // Like the shell, an empty entry of a nonempty PATH is the working directory.
      if (directory.length === 0 && searchPath.length === 0) continue;
      const candidate = path.join(directory || cwd, "t3");
      if (directory.length === 0) {
        // The shell passes over a working-directory entry it cannot run and keeps searching.
        const info = yield* fs.stat(candidate).pipe(Effect.option);
        if (Option.isNone(info) || info.value.type !== "File" || (info.value.mode & 0o111) === 0) {
          continue;
        }
        candidates.add(candidate);
        break;
      }
      if (
        yield* fs.exists(candidate).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not check the t3 command on PATH", {
              launchedAs: candidate,
              cause,
            }).pipe(Effect.as(false)),
          ),
        )
      ) {
        candidates.add(candidate);
        break;
      }
    }
    const versionsDir = pinnedRuntimeVersionsDir(path, input.baseDir);
    const realVersionsDir = yield* fs
      .realPath(versionsDir)
      .pipe(Effect.orElseSucceed(() => versionsDir));
    // The service does not see the installer's bin dir or PATH; the installer records its launcher.
    const recorded = yield* fs
      .readFileString(path.join(path.dirname(versionsDir), "launchers"))
      .pipe(Effect.orElseSucceed(() => ""));
    for (const launcher of recorded.split(/\r?\n/)) {
      if (path.isAbsolute(launcher) && path.basename(launcher) === "t3") {
        candidates.add(path.resolve(launcher));
      }
    }
    const target = pinnedRuntimePaths(path, input.baseDir, input.targetVersion, platform);
    for (const launchedAs of candidates) {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const linkTarget = yield* fs.readLink(launchedAs).pipe(
            Effect.asSome,
            Effect.catchIf(
              (error) =>
                error.reason._tag === "NotFound" ||
                (error.reason.cause as NodeJS.ErrnoException | undefined)?.code === "EINVAL",
              () => Effect.succeedNone,
            ),
          );
          // A legacy symlink, or the script install.sh and `t3 update` write.
          const current = Option.isSome(linkTarget)
            ? path.resolve(path.dirname(launchedAs), linkTarget.value)
            : yield* readPosixLauncherTarget(launchedAs);
          if (current === undefined) return;
          // The installer may have reached the same T3 home through a symlink.
          if (
            !launcherOwnsVersionsDir(path, versionsDir, current) &&
            !launcherOwnsVersionsDir(
              path,
              realVersionsDir,
              yield* fs.realPath(current).pipe(Effect.orElseSucceed(() => current)),
            )
          )
            return;
          yield* writePosixLauncher({
            launcher: launchedAs,
            executable: target.entryPath,
            exclusive: false,
          });
        }),
      ).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.logWarning("Could not move the t3 command to the updated version", {
                launchedAs,
                cause,
              }),
        ),
      );
    }
  },
);

/** Completes when the launcher asks this server to stop, which Windows cannot signal. */
export const awaitServiceLauncherStop = Effect.fn("cloud.service_launcher_client.await_stop")(
  function* (options?: { readonly currentVersion?: string }) {
    const startup = yield* resolveStartup(options).pipe(Effect.option);
    if (Option.isNone(startup) || !startup.value.managed) return yield* Effect.never;
    const { host } = startup.value;
    return yield* Effect.callback<void>((resume) => {
      const onMessage = (...args: ReadonlyArray<unknown>) => {
        if (decodeServiceLauncherParentMessage(args[0])?.type === "stop") resume(Effect.void);
      };
      host.on("message", onMessage);
      return Effect.sync(() => host.off("message", onMessage));
    });
  },
);

/**
 * A protocol-3 launcher predates the launcher's 10 MiB log cap, and a remote update never
 * replaces it, so the server caps the log that launchd or systemd appends to. Caps it once,
 * then every 10 minutes for the rest of the scope.
 *
 * @public Upstream test seam; Jones tests do not import it.
 */
export const capLegacyLauncherLog = Effect.fn(
  "cloud.service_launcher_client.cap_legacy_launcher_log",
)(function* () {
  // Only a server the service manager started; tests and manual launches leave the unit alone.
  const unitName = (yield* HostProcess.Environment)[SERVICE_UNIT_ENV]?.trim();
  if (!unitName) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const defaultUnitPath = yield* bootServiceUnitPath();
  if (defaultUnitPath === undefined) return;
  const unitPath = path.join(path.dirname(defaultUnitPath), path.basename(unitName));
  const contents = yield* fs.readFileString(unitPath).pipe(Effect.option);
  // A Windows task passes its log to the launcher as a flag, so it has no path here.
  const logPath = Option.isSome(contents) ? serviceUnitLogPathOf(contents.value) : undefined;
  if (logPath === undefined) return;
  const cap = Effect.promise(() => boundServiceLog(logPath));
  yield* cap;
  yield* cap.pipe(
    Effect.delay(Duration.millis(SERVICE_LOG_CHECK_INTERVAL_MS)),
    Effect.forever,
    Effect.forkScoped,
  );
});

export const make = Effect.fn("cloud.service_launcher_client.make")(function* (options?: {
  readonly currentVersion?: string;
}) {
  const { host, context, managed } = yield* resolveStartup(options);
  // prepareTrial runs later, outside whatever context built the client.
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const qualifiedOperations = yield* QualifiedTrialOperations;
  const updateAdmission = yield* UpdateAdmission.UpdateAdmissionFence;
  if (context?.protocol === 3) yield* Effect.forkScoped(capLegacyLauncherLog());

  const exchange = (
    message: ServiceLauncherChildMessage,
    accept: (reply: ServiceLauncherParentMessage) => boolean,
    qualifiedReceipt?: QualifiedTrialReceipt,
  ) =>
    Effect.callback<ServiceLauncherParentMessage, ServiceLauncherClientError>((resume) => {
      if (!managed) {
        resume(Effect.fail(new ServiceLauncherClientError({ operation: "unmanaged" })));
        return;
      }

      let settled = false;
      const cleanup = () => {
        host.off("message", onMessage);
        host.off("disconnect", onDisconnect);
      };
      const settle = (
        effect: Effect.Effect<ServiceLauncherParentMessage, ServiceLauncherClientError>,
      ) => {
        if (settled) return;
        settled = true;
        cleanup();
        resume(effect);
      };
      const onMessage = (...args: ReadonlyArray<unknown>) => {
        const reply = decodeServiceLauncherParentMessage(args[0]);
        if (qualifiedReceipt !== undefined) {
          const raw = args[0];
          if (
            typeof raw === "object" &&
            raw !== null &&
            "type" in raw &&
            raw.type === "committed"
          ) {
            if (
              reply?.type !== "committed" ||
              reply.startupGateProtocol !== 1 ||
              reply.qualified === undefined ||
              reply.updateId !== qualifiedReceipt.updateId ||
              !sameQualifiedTrialIdentity(qualifiedReceipt, reply.qualified)
            ) {
              settle(Effect.fail(new ServiceLauncherClientError({ operation: "qualified-proof" })));
              return;
            }
          }
        }
        if (reply !== undefined && accept(reply)) settle(Effect.succeed(reply));
      };
      const onDisconnect = () =>
        settle(Effect.fail(new ServiceLauncherClientError({ operation: "disconnect" })));

      host.on("message", onMessage);
      host.on("disconnect", onDisconnect);
      try {
        const sent = host.send(message, (error) => {
          if (error !== null) {
            settle(
              Effect.fail(new ServiceLauncherClientError({ operation: "send", cause: error })),
            );
          }
        });
        if (!sent && qualifiedReceipt !== undefined)
          settle(Effect.fail(new ServiceLauncherClientError({ operation: "send" })));
      } catch (cause) {
        settle(Effect.fail(new ServiceLauncherClientError({ operation: "send", cause })));
      }

      return Effect.sync(cleanup);
    }).pipe(
      Effect.timeoutOrElse({
        duration: "30 seconds",
        orElse: () => Effect.fail(new ServiceLauncherClientError({ operation: "timeout" })),
      }),
    );

  let acceptedMigrationPlan: MigrationPlan | undefined = context?.update?.migrationPlan;
  let queries = 0;
  // The legacy self-update service captures this client. Bind policy to its exact
  // operation while that existing install runs, and release it on every exit.
  const recoveryPolicies = new Map<string, "clone-required" | "clone-or-copy">();
  const stateRecoveryPolicy =
    context?.protocol === SERVICE_LAUNCHER_PROTOCOL &&
    context.stateRecoveryPolicyProtocol === 1 &&
    context.qualifiedUpdatesProtocol === 1 &&
    context.startupGateProtocol === 1 &&
    context.updateOperationsProtocol === 1;
  const withStateRecoveryPolicy = <A, E, R>(
    operationId: string,
    policy: "clone-required" | "clone-or-copy",
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | ServiceLauncherRejectedError, R> =>
    Effect.acquireUseRelease(
      Effect.suspend(() => {
        if (
          !stateRecoveryPolicy ||
          recoveryPolicies.has(operationId) ||
          !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(operationId)
        )
          return Effect.fail(
            new ServiceLauncherRejectedError({
              targetVersion: context?.childVersion ?? "unknown",
              reason: "recovery-policy-unsupported: The launcher cannot bind this recovery policy.",
            }),
          );
        recoveryPolicies.set(operationId, policy);
        return Effect.void;
      }),
      () => effect,
      () =>
        Effect.sync(() => {
          recoveryPolicies.delete(operationId);
        }),
    );
  const requestUpdateUnfenced = (input: {
    readonly targetVersion: string;
    readonly dbPath: string;
    readonly stagedHandle?: string;
    readonly operationId?: string;
    readonly qualifiedRecoveryProtocol?: 1;
    readonly stateRecovery?: "clone-required" | "clone-or-copy";
  }) =>
    Effect.suspend(() => {
      const scoped =
        input.operationId === undefined ? undefined : recoveryPolicies.get(input.operationId);
      if (
        scoped !== undefined &&
        input.stateRecovery !== undefined &&
        scoped !== input.stateRecovery
      )
        return Effect.fail(
          new ServiceLauncherRejectedError({
            targetVersion: input.targetVersion,
            reason: "recovery-policy-conflict: The operation recovery policy changed.",
          }),
        );
      const stateRecovery = scoped ?? input.stateRecovery;
      if (
        (stateRecovery === "clone-required" && !stateRecoveryPolicy) ||
        (stateRecovery !== undefined && stateRecoveryPolicy && input.stagedHandle === undefined)
      )
        return Effect.fail(
          new ServiceLauncherRejectedError({
            targetVersion: input.targetVersion,
            reason:
              "recovery-policy-unsupported: Refresh the launcher before choosing a recovery policy.",
          }),
        );
      const { stateRecovery: _requestedStateRecovery, ...legacyInput } = input;
      return input.qualifiedRecoveryProtocol !== undefined &&
        context?.qualifiedRecoveryProtocol !== 1
        ? Effect.fail(
            new ServiceLauncherRejectedError({
              targetVersion: input.targetVersion,
              reason:
                "bootstrap-required: The launcher cannot activate historical enrollment receipts. Refresh it on this host first.",
            }),
          )
        : input.operationId !== undefined && context?.updateOperationsProtocol !== 1
          ? Effect.fail(
              new ServiceLauncherRejectedError({
                targetVersion: input.targetVersion,
                reason:
                  "bootstrap-required: The launcher cannot retain caller-bound update operations.",
              }),
            )
          : input.stagedHandle !== undefined &&
              (context?.qualifiedUpdatesProtocol !== 1 || context.startupGateProtocol !== 1)
            ? Effect.fail(
                new ServiceLauncherRejectedError({
                  targetVersion: input.targetVersion,
                  reason:
                    "bootstrap-required: The installed launcher cannot activate qualified Jones artifacts. Upgrade it on this host first.",
                }),
              )
            : context !== undefined && context.protocol !== SERVICE_LAUNCHER_PROTOCOL
              ? Effect.fail(
                  new ServiceLauncherRejectedError({
                    targetVersion: input.targetVersion,
                    reason:
                      "The installed service launcher must be upgraded before another remote update.",
                  }),
                )
              : exchange(
                  {
                    type: "request-update",
                    ...legacyInput,
                    ...(!stateRecoveryPolicy || stateRecovery === undefined
                      ? {}
                      : { stateRecovery }),
                  },
                  (reply) =>
                    (reply.type === "update-accepted" &&
                      (input.operationId === undefined || reply.updateId === input.operationId)) ||
                    (reply.type === "update-rejected" &&
                      (input.operationId === undefined || reply.operationId === input.operationId)),
                ).pipe(
                  Effect.flatMap((reply) =>
                    reply.type === "update-accepted"
                      ? Effect.sync(() => {
                          acceptedMigrationPlan = reply.migrationPlan;
                          return reply.updateId;
                        })
                      : reply.type === "update-rejected"
                        ? Effect.fail(
                            new ServiceLauncherRejectedError({
                              targetVersion: input.targetVersion,
                              reason: reply.reason,
                              ...(input.operationId === undefined
                                ? {}
                                : { operationId: input.operationId }),
                            }),
                          )
                        : Effect.die("service launcher returned an impossible update response"),
                  ),
                );
    });

  const requestUpdate: ServiceLauncherClient["Service"]["requestUpdate"] = (input) =>
    updateAdmission
      .withLauncherHandoff(
        guardFollowerLauncher(requestUpdateUnfenced(input)).pipe(
          Effect.mapError((error) =>
            isAutomaticActivationWithdrawn(error)
              ? new ServiceLauncherRejectedError({
                  targetVersion: input.targetVersion,
                  reason: error.message,
                  cause: error,
                })
              : error,
          ),
        ),
        isServiceLauncherRejected,
      )
      .pipe(
        Effect.mapError((error) =>
          isUpdateAdmissionBusy(error)
            ? new ServiceLauncherClientError({ operation: "unmanaged", cause: error })
            : error,
        ),
      );

  const pending = context?.update?.status === "pending" ? context.update : undefined;
  let outcome: ServerSelfUpdateOutcome | undefined =
    context?.update === undefined || context.update.status === "pending"
      ? undefined
      : context.update;
  const qualifiedTransaction =
    context?.update !== undefined &&
    "qualified" in context.update &&
    context.update.qualified !== undefined;
  const requiresQualifiedTrialGate = pending !== undefined && pending.qualified !== undefined;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // The installed launcher reloads the user manager after commit. Mirror its watch before IPC.
  const keepOomdWatch =
    platform === "linux"
      ? spawner
          .exitCode(
            ChildProcess.make("/bin/sh", ["-c", RESTORE_OOMD_WATCH_SCRIPT], {
              env: environment,
              stdin: "ignore",
              stdout: "ignore",
              stderr: "ignore",
            }),
          )
          .pipe(Effect.timeout("30 seconds"), Effect.ignore)
      : Effect.void;
  let qualifiedAttempted = false;
  const prepareQualifiedTrial: ServiceLauncherClient["Service"]["prepareQualifiedTrial"] = (
    witness,
  ) =>
    Effect.suspend(() => {
      if (qualifiedAttempted)
        return Effect.fail(new ServiceLauncherClientError({ operation: "qualified-replay" }));
      qualifiedAttempted = true;
      if (
        !requiresQualifiedTrialGate ||
        pending?.qualified === undefined ||
        context?.protocol !== SERVICE_LAUNCHER_PROTOCOL ||
        context.qualifiedUpdatesProtocol !== 1 ||
        context.startupGateProtocol !== 1
      )
        return Effect.fail(new ServiceLauncherClientError({ operation: "qualified-proof" }));
      const qualified = pending.qualified;
      return Effect.gen(function* () {
        const receipt = yield* qualifiedOperation(async (signal) => {
          const receipt = await qualifiedOperations.receipt({
            updateId: pending.id,
            qualified,
            witness,
            signal,
          });
          assertQualifiedTrialBinding({ updateId: pending.id, qualified, receipt });
          await qualifiedOperations.assertUnreserved(receipt);
          return receipt;
        }, "qualified-proof");
        const reply = yield* exchange(
          { type: "prepared", updateId: pending.id, startupGateProtocol: 1, qualified: receipt },
          (reply) => reply.type === "committed",
          receipt,
        );
        if (reply.type !== "committed" || reply.qualified === undefined)
          return yield* new ServiceLauncherClientError({ operation: "qualified-proof" });
        yield* qualifiedOperation(
          (signal) => qualifiedOperations.reserve({ receipt, signal }),
          "qualified-reservation",
        );
        outcome = {
          id: pending.id,
          fromVersion: pending.fromVersion,
          targetVersion: pending.targetVersion,
          status: "committed",
        };
        return outcome;
      });
    });
  const ordinaryPrepareTrial = yield* Effect.cached(
    pending !== undefined && !requiresQualifiedTrialGate
      ? keepOomdWatch.pipe(
          Effect.andThen(
            exchange(
              { type: "prepared", updateId: pending.id },
              (reply) => reply.type === "committed" && reply.updateId === pending.id,
            ),
          ),
          Effect.flatMap((reply) => {
            if (reply.type !== "committed") {
              return Effect.die("service launcher returned an impossible prepared response");
            }
            outcome = {
              id: pending.id,
              fromVersion: pending.fromVersion,
              targetVersion: pending.targetVersion,
              status: "committed" as const,
            };
            return Effect.succeed(outcome);
          }),
        )
      : Effect.succeed(outcome),
  );
  const trialOutcome = requiresQualifiedTrialGate
    ? Effect.suspend(() =>
        outcome === undefined
          ? Effect.fail(new ServiceLauncherClientError({ operation: "qualified-proof" }))
          : Effect.succeed(outcome),
      )
    : ordinaryPrepareTrial;

  const prepareTrial: ServiceLauncherClient["Service"]["prepareTrial"] = (input) =>
    trialOutcome.pipe(
      Effect.tap((result) =>
        result?.status === "committed" && pending !== undefined && !qualifiedTransaction
          ? repointLaunchers({ baseDir: input.baseDir, targetVersion: result.targetVersion }).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path),
              Effect.provideService(HostProcess.Environment, environment),
              Effect.provideService(HostProcess.Platform, platform),
            )
          : Effect.void,
      ),
    );

  const reconcileFailed = (
    message: Extract<
      ServiceLauncherChildMessage,
      { type: "reconcile-failed-update" | "record-retired-operation" }
    >,
  ) =>
    context?.updateSettlementProtocol !== 1
      ? Effect.succeed({ result: "refused" as const, reason: "capability-unsupported" as const })
      : exchange(
          message,
          (reply) =>
            reply.type === "update-reconciled" &&
            reply.operationId === message.operationId &&
            reply.requestId === message.requestId,
        ).pipe(
          Effect.map((reply): ServiceUpdateReconciliationResult => {
            if (reply.type !== "update-reconciled")
              throw new Error("Unexpected settlement response.");
            return reply.result === "refused"
              ? { result: reply.result, reason: reply.reason }
              : { result: reply.result };
          }),
        );

  return ServiceLauncherClient.of({
    managed,
    protocol: context?.protocol,
    requiresQualifiedTrialGate,
    prepareQualifiedTrial,
    qualifiedUpdates: context?.qualifiedUpdatesProtocol === 1 && context.startupGateProtocol === 1,
    qualifiedStaging: context?.qualifiedUpdatesProtocol === 1,
    qualifiedPrivateStaging:
      context?.privateStageProtocol === 1 && context.startupGateProtocol === 1,
    qualifiedRecovery: context?.qualifiedRecoveryProtocol === 1,
    stateRecoveryPolicy,
    withStateRecoveryPolicy,
    qualifiedOperations: context?.updateOperationsProtocol === 1,
    qualifiedRetirement: context?.updateRetirementProtocol === 1,
    qualifiedOutcomes: context?.updateOutcomeProtocol === 1,
    qualifiedSettlement: context?.updateSettlementProtocol === 1,
    reconcileFailedUpdate: Effect.fn("ServiceLauncherClient.reconcileFailedUpdate")(
      function* (input) {
        return yield* reconcileFailed({ type: "reconcile-failed-update", ...input });
      },
    ),
    recordRetiredOperation: Effect.fn("ServiceLauncherClient.recordRetiredOperation")(
      function* (input) {
        return yield* reconcileFailed({ type: "record-retired-operation", ...input });
      },
    ),
    reconcileUpdate: Effect.fn("ServiceLauncherClient.reconcileUpdate")((operationId) =>
      context?.updateOutcomeProtocol !== 1
        ? Effect.succeed({
            outcome: "unknown" as const,
            reason: "bootstrap-required: The launcher cannot report update outcomes.",
          })
        : Effect.suspend(() => {
            const queryId = ++queries;
            return exchange(
              { type: "reconcile-update", operationId, queryId },
              (reply) =>
                reply.type === "update-outcome" &&
                reply.operationId === operationId &&
                reply.queryId === queryId,
            ).pipe(
              Effect.map((reply) => {
                if (reply.type !== "update-outcome")
                  throw new Error("Unexpected outcome response.");
                return {
                  outcome: reply.outcome,
                  ...(reply.reason === undefined ? {} : { reason: reply.reason }),
                };
              }),
            );
          }),
    ),
    retireUpdate: Effect.fn("ServiceLauncherClient.retireUpdate")((input) =>
      context?.updateRetirementProtocol !== 1
        ? Effect.succeed({
            retired: false,
            reason: "bootstrap-required: The launcher cannot revoke retired staged updates.",
          })
        : exchange(
            { type: "request-retire-update", ...input },
            (reply) =>
              reply.type === "update-retired" &&
              reply.operationId === input.operationId &&
              reply.stagedHandle === input.stagedHandle,
          ).pipe(
            Effect.map((reply) => {
              if (reply.type !== "update-retired")
                throw new Error("Unexpected retirement response.");
              return {
                retired: reply.retired,
                ...(reply.reason === undefined ? {} : { reason: reply.reason }),
              };
            }),
          ),
    ),
    ...(context === undefined ? {} : { currentVersion: context.childVersion }),
    ...(context?.launcherVersion === undefined ? {} : { launcherVersion: context.launcherVersion }),
    requestUpdate,
    get qualifiedUpdateMigrationPlan() {
      return acceptedMigrationPlan;
    },
    get qualifiedStartupOutcome() {
      return qualifiedTransaction ? outcome : undefined;
    },
    prepareTrial,
    ...(context?.launcherHandoffProtocol !== 1
      ? {}
      : {
          markRuntimeReady: Effect.suspend(() => {
            const queryId = ++queries;
            return exchange(
              { type: "runtime-ready", childVersion: context.childVersion, queryId },
              (reply) => reply.type === "runtime-ready-accepted" && reply.queryId === queryId,
            ).pipe(Effect.asVoid);
          }),
          requestLauncherHandoff: Effect.suspend(() => {
            const queryId = ++queries;
            return exchange(
              { type: "request-launcher-handoff", queryId },
              (reply) => reply.type === "launcher-handoff-outcome" && reply.queryId === queryId,
            ).pipe(
              Effect.map((reply) => {
                if (reply.type !== "launcher-handoff-outcome")
                  throw new Error("Unexpected launcher handoff response.");
                return reply.outcome;
              }),
            );
          }),
        }),
  });
});

// Well inside the launcher's prepared deadline.
const MIGRATING_REPORT_INTERVAL = "1 minute";

/**
 * The launcher restarts its prepared deadline on each report, so a long migration is not rolled
 * back. Built before persistence, unlike the client, so it runs while migrations do.
 */
export const layerReportTrialMigrations = Layer.effectDiscard(
  Effect.gen(function* () {
    const { host, context } = yield* resolveStartup();
    const pending = context?.update?.status === "pending" ? context.update : undefined;
    if (pending === undefined) return;
    const migration = yield* DatabaseMigrationProgress.DatabaseMigrationProgress;
    yield* Ref.get(migration.current).pipe(
      Effect.flatMap((step) =>
        step === null
          ? Effect.void
          : // A closed channel reaches the callback instead of throwing.
            Effect.sync(() => host.send({ type: "migrating", updateId: pending.id }, () => {})),
      ),
      Effect.repeat(Schedule.spaced(MIGRATING_REPORT_INTERVAL)),
      Effect.forkScoped,
    );
  }).pipe(Effect.ignore),
);

export const layer = Layer.effect(ServiceLauncherClient, make());
