import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import {
  JONES_RECOVER_CLEANUP_TIMEOUT_MS,
  type JonesOperationId,
  type JonesOperationReceipt,
} from "@t3tools/contracts/jones/jonesOperations";
import {
  JonesInstallDiagnosticsReport,
  projectInstallDiagnostics,
  type InstallDiagnosticsInput,
} from "@t3tools/contracts/jones/jonesUpdateDiagnostics";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { resolveCliAuthConfig } from "../../cli/config.ts";
import * as ServerConfig from "../../config.ts";
import { readLiveServerRuntimeState } from "../../serverRuntimeState.ts";
import { JONES_OPERATION_RECEIPTS_HEADER } from "./serverCapability.ts";

export class InstallRecoveryError extends Schema.TaggedError<InstallRecoveryError>()(
  "InstallRecoveryError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

const isInstallRecoveryError = Schema.is(InstallRecoveryError);
const decodeOperationRead = HttpApiClient.decodeResponse(EnvironmentHttpApi, {
  group: "jonesUpdates",
  endpoint: "operationRead",
});

type HostAction =
  | { readonly type: "status" }
  | {
      readonly type: "operation" | "refresh-outcome" | "inspect-cleanup";
      readonly environmentId: EnvironmentId;
      readonly operationId: JonesOperationId;
    }
  | {
      readonly type: "stop";
      readonly environmentId: EnvironmentId;
      readonly operationId: JonesOperationId;
      readonly stopId: JonesOperationId;
    }
  | {
      readonly type: "recover-cleanup";
      readonly environmentId: EnvironmentId;
      readonly operationId: JonesOperationId;
      readonly jobId: JonesOperationId;
    };

const withHost = Effect.fn("InstallRecovery.withHost")(function* <A, E, R>(
  flags: { readonly baseDir: Option.Option<string>; readonly json: boolean },
  operate: boolean,
  run: (origin: string, token: string) => Effect.Effect<A, E, R>,
  onOffline?: () => Effect.Effect<A, E, R>,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, {
    quietLogs: flags.json,
    ...(onOffline === undefined ? {} : { prepareDirectories: false }),
  });
  const minimumLogLevel = flags.json ? "Error" : config.logLevel;
  return yield* Effect.gen(function* () {
    const runtime = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
    if (Option.isNone(runtime)) {
      if (onOffline !== undefined) return yield* onOffline();
      return yield* new InstallRecoveryError({
        detail: `No running Jones Code server uses ${config.baseDir}. Run this command on the host that owns the update.`,
      });
    }
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    return yield* Effect.acquireUseRelease(
      auth.issueSession({
        label: "t3 jones updates cli",
        ttl: Duration.minutes(2),
        scopes: operate
          ? [AuthOrchestrationReadScope, AuthOrchestrationOperateScope]
          : [AuthOrchestrationReadScope],
      }),
      (session) => run(runtime.value.origin, session.token),
      (session) => auth.revokeSession(session.sessionId).pipe(Effect.ignore({ log: true })),
    );
  }).pipe(
    Effect.scoped,
    Effect.provideService(References.MinimumLogLevel, minimumLogLevel),
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
      ),
    ),
  );
});

function verifyReceipt(
  receipt: JonesOperationReceipt | null,
  environmentId: EnvironmentId,
  operationId: JonesOperationId,
) {
  if (
    receipt !== null &&
    (receipt.environmentId !== environmentId || receipt.operationId !== operationId)
  ) {
    return Effect.fail(
      new InstallRecoveryError({ detail: "The host returned a receipt for a different update." }),
    );
  }
  return Effect.succeed(receipt);
}

export const runHostRecovery = Effect.fn("InstallRecovery.runHost")(function* (
  flags: Parameters<typeof withHost>[0],
  action: HostAction,
) {
  const operate = action.type !== "status" && action.type !== "operation";
  return yield* withHost(flags, operate, (origin, token) =>
    Effect.gen(function* () {
      const client = (yield* HttpApiClient.make(EnvironmentHttpApi, { baseUrl: origin }))
        .jonesUpdates;
      const headers = { authorization: `Bearer ${token}` };
      const state = yield* client.state({ headers, query: {} });
      if (action.type === "status") return { state };
      if (state === null) {
        return yield* new InstallRecoveryError({
          detail: "Durable update operation receipts are unsupported on this host.",
        });
      }
      if (state.environmentId !== action.environmentId) {
        return yield* new InstallRecoveryError({
          detail: "The live server does not match the requested environment ID.",
        });
      }
      const { environmentId, operationId } = action;
      if (action.type === "stop") {
        const receipt = yield* client.operationStop({
          headers,
          payload: { environmentId, operationId, stopId: action.stopId },
        });
        return { receipt: yield* verifyReceipt(receipt, environmentId, operationId) };
      }
      const inspected = action.type === "inspect-cleanup" || action.type === "recover-cleanup";
      const response = yield* client.operationRead({
        headers,
        payload: {
          environmentId,
          operationIds: [operationId],
          ...(inspected ? { inspectCleanup: operationId } : {}),
          ...(action.type === "refresh-outcome" ? { refreshInstallOutcome: operationId } : {}),
        },
        responseMode: "response-only",
      });
      const availability = response.headers[JONES_OPERATION_RECEIPTS_HEADER];
      if (availability === "unsupported") {
        return yield* new InstallRecoveryError({
          detail: "Durable update operation receipts are unsupported on this host.",
        });
      }
      const read = yield* decodeOperationRead(response).pipe(
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
            new InstallRecoveryError({
              detail: "The exact update receipt could not be read. Check the host before retrying.",
            }),
        ),
      );
      const entry = read.receipts[0];
      if (read.receipts.length !== 1 || entry?.operationId !== operationId) {
        return yield* new InstallRecoveryError({
          detail: "The host did not return a result for the exact update operation.",
        });
      }
      const receipt = yield* verifyReceipt(entry.receipt, environmentId, operationId);
      if (
        receipt === null &&
        availability !== "supported" &&
        state.capability.operations !== 1 &&
        state.capability.operationReceipts !== 1
      ) {
        return yield* new InstallRecoveryError({
          detail: "This server did not establish whether it can read the retained update receipt.",
        });
      }
      const inspection = read.cleanupInspection;
      if (action.type !== "recover-cleanup") {
        return {
          receipt,
          ...(inspected
            ? {
                cleanup: {
                  operationId,
                  status: inspection?.status ?? "unproved",
                  ...(inspection?.attachmentState === undefined
                    ? {}
                    : { attachmentState: inspection.attachmentState }),
                },
              }
            : {}),
        };
      }
      if (
        receipt?.jobId !== action.jobId ||
        inspection?.operationId !== operationId ||
        inspection.status !== "eligible" ||
        inspection.recoveryToken === undefined
      ) {
        return yield* new InstallRecoveryError({
          detail:
            "The requested job did not pass a fresh cleanup inspection. Read the operation again before retrying.",
        });
      }
      if (inspection.attachmentState === "mounted") {
        return yield* new InstallRecoveryError({
          detail:
            "The disk image is still mounted. Use Recover cleanup in the update panel to review and confirm the unmount.",
        });
      }
      const result = yield* client.recoverCleanup({
        headers,
        payload: {
          environmentId,
          operationId,
          jobId: action.jobId,
          recoveryToken: inspection.recoveryToken,
          confirmed: true,
        },
      });
      if (result.recoveredCleanup === null) {
        return yield* new InstallRecoveryError({
          detail:
            "The host could not prove cleanup release. Read the operation again before retrying.",
        });
      }
      return { receipt: yield* verifyReceipt(result.recoveredCleanup, environmentId, operationId) };
    }).pipe(
      Effect.timeout(
        action.type === "recover-cleanup"
          ? Duration.millis(JONES_RECOVER_CLEANUP_TIMEOUT_MS + 30_000)
          : Duration.seconds(20),
      ),
      Effect.mapError((error) =>
        isInstallRecoveryError(error)
          ? error
          : new InstallRecoveryError({
              detail: `The host did not return a usable ${action.type} response. Check the selected server and CLI version. Read the exact operation before repeating an action.`,
            }),
      ),
      Effect.provide(FetchHttpClient.layer),
    ),
  );
});

const decodeDiagnostics = HttpApiClient.decodeResponse(EnvironmentHttpApi, {
  group: "jonesUpdates",
  endpoint: "diagnostics",
});

export const runInstallInspect = Effect.fn("InstallRecovery.inspect")(function* (
  flags: Parameters<typeof withHost>[0] & { readonly offline: boolean },
  input: InstallDiagnosticsInput,
) {
  const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
    quietLogs: flags.json,
    prepareDirectories: false,
  });
  const baseDir = config.baseDir;
  const stateDir = config.stateDir;
  const loadDiagnostics = Effect.promise(() => import("./diagnostics.ts"));
  const fallback = (warning: string) =>
    loadDiagnostics.pipe(
      Effect.flatMap(({ readHostInstallDiagnostics }) =>
        readHostInstallDiagnostics(input, { baseDir, stateDir, warnings: [warning] }),
      ),
    );
  if (flags.offline)
    return yield* fallback("Offline mode selected. Skipped the local server connection.");
  const noServer = () =>
    fallback("The local server is unavailable. Showing retained evidence where available.");
  return yield* withHost(
    flags,
    false,
    (origin, token) =>
      Effect.gen(function* () {
        const api = yield* HttpApiClient.make(EnvironmentHttpApi, { baseUrl: origin });
        const headers = { authorization: `Bearer ${token}` };
        const { includePlan, ...fields } = input;
        const response = yield* api.jonesUpdates
          .diagnostics({
            headers,
            query: {
              ...fields,
              ...(includePlan === undefined ? {} : { includePlan: includePlan ? "true" : "false" }),
            },
            responseMode: "response-only",
          })
          .pipe(
            Effect.timeoutOrElse({ duration: "16 seconds", orElse: () => Effect.succeed(null) }),
            Effect.orElseSucceed(() => null),
          );
        if (response === null) return yield* noServer();
        if (response.status === 404) {
          const updateState = yield* api.jonesUpdates.state({ headers, query: {} }).pipe(
            Effect.timeout("3 seconds"),
            Effect.orElseSucceed(() => null),
          );
          const { readHostInstallDiagnostics } = yield* loadDiagnostics;
          return yield* readHostInstallDiagnostics(input, {
            baseDir,
            stateDir,
            updateState,
            warnings: [
              "This server lacks the diagnostics route. Showing legacy server status and retained evidence where available.",
              "Fleet evidence is read from disk because the legacy fleet status route takes a writer lock.",
            ],
          });
        }
        const unusable = () =>
          new InstallRecoveryError({
            detail: "The local server refused the diagnostics read or returned an unusable report.",
          });
        if (response.status !== 200) return yield* unusable();
        const decoded = yield* decodeDiagnostics(response).pipe(Effect.mapError(unusable));
        return (
          projectInstallDiagnostics(JonesInstallDiagnosticsReport, decoded) ?? (yield* unusable())
        );
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    noServer,
  );
});
