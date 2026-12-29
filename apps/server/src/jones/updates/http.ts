import {
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthEnvironmentMaintainScope,
} from "@t3tools/contracts/auth";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { failEnvironmentInternal, requireEnvironmentScope } from "../../auth/http.ts";
import { InstallDiagnostics } from "./diagnostics.ts";
import { JonesUpdates } from "./service.ts";
import * as SourceRelation from "./sourceRelation.ts";
import { stampProgressReportedAt } from "./progress.ts";
import { JONES_OPERATION_RECEIPTS_HEADER } from "./serverCapability.ts";

const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeader(response, "cache-control", "no-store")),
);

export const jonesUpdatesHttpApiLayer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "jonesUpdates",
  (handlers) =>
    Effect.gen(function* () {
      const updates = yield* JonesUpdates;
      const sourceRelation = yield* SourceRelation.JonesSourceRelation;
      const diagnostics = yield* Effect.serviceOption(InstallDiagnostics);
      return handlers
        .handle("diagnostics", ({ query: { includePlan, ...query } }) =>
          Effect.gen(function* () {
            yield* requireEnvironmentScope(AuthOrchestrationReadScope);
            yield* noStore;
            if (Option.isNone(diagnostics)) return yield* failEnvironmentInternal("internal_error");
            return yield* diagnostics.value.read(
              {
                ...query,
                ...(includePlan === undefined ? {} : { includePlan: includePlan === "true" }),
              },
              {
                fenced: false,
                limits: { runtimeMode: "approval-required", interactionMode: "default" },
              },
            );
          }),
        )
        .handle("operationStart", ({ payload }) =>
          Effect.gen(function* () {
            yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
            yield* noStore;
            return yield* updates.operationStart(payload);
          }),
        )
        .handle("operationStartBound", ({ payload }) =>
          Effect.gen(function* () {
            yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
            yield* noStore;
            return yield* updates.operationStartBound(payload);
          }),
        )
        .handle("operationStop", ({ payload }) =>
          Effect.gen(function* () {
            yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
            yield* noStore;
            return yield* updates.operationStop(payload);
          }),
        )
        .handle("operationFence", ({ payload }) =>
          Effect.gen(function* () {
            yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
            yield* noStore;
            return yield* updates.operationFence(payload);
          }),
        )
        .handle("operationFenceBound", ({ payload }) =>
          Effect.gen(function* () {
            yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
            yield* noStore;
            return yield* updates.operationFenceBound(payload);
          }),
        )
        .handle("operationRead", ({ payload }) =>
          Effect.gen(function* () {
            yield* requireEnvironmentScope(AuthOrchestrationReadScope);
            yield* noStore;
            if (payload.inspectCleanup !== undefined || payload.refreshInstallOutcome !== undefined)
              yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
            yield* HttpEffect.appendPreResponseHandler((_request, response) =>
              Effect.succeed(
                HttpServerResponse.setHeader(
                  response,
                  JONES_OPERATION_RECEIPTS_HEADER,
                  updates.operationReceiptReadsSupported ? "supported" : "unsupported",
                ),
              ),
            );
            return yield* updates.operationRead(payload);
          }),
        )
        .handle("abandonStage", ({ payload }) =>
          Effect.gen(function* () {
            yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
            yield* noStore;
            return yield* updates.abandonStage(payload);
          }),
        )
        .handle("recoverCleanup", ({ payload }) =>
          Effect.gen(function* () {
            yield* requireEnvironmentScope(AuthOrchestrationReadScope);
            yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
            yield* noStore;
            return yield* updates.recoverCleanup(payload);
          }),
        )
        .handle("recoveryPreflight", ({ payload }) =>
          Effect.gen(function* () {
            yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
            yield* noStore;
            return yield* updates.recoveryPreflight(payload);
          }),
        )
        .handle("reconcile", ({ payload }) =>
          Effect.gen(function* () {
            yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
            yield* noStore;
            return yield* updates.reconcile(payload);
          }),
        )
        .handle("recordRetired", ({ payload }) =>
          Effect.gen(function* () {
            yield* requireEnvironmentScope(AuthEnvironmentMaintainScope);
            yield* noStore;
            return yield* updates.recordRetired(payload);
          }),
        )
        .handle("prepareNative", ({ payload }) =>
          Effect.gen(function* () {
            yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
            yield* noStore;
            return yield* updates.prepareNative(payload);
          }),
        )
        .handle("prepareQuit", () =>
          Effect.gen(function* () {
            yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
            yield* noStore;
            return yield* updates.prepareQuit;
          }),
        )
        .handle("state", ({ query }) =>
          Effect.gen(function* () {
            yield* requireEnvironmentScope(AuthOrchestrationReadScope);
            yield* noStore;
            const state = yield* updates.state(query.after);
            return stampProgressReportedAt(state, yield* Clock.currentTimeMillis);
          }),
        )
        .handle("machineBuilds", () =>
          Effect.gen(function* () {
            yield* requireEnvironmentScope(AuthOrchestrationReadScope);
            yield* noStore;
            if (Option.isNone(diagnostics)) return yield* failEnvironmentInternal("internal_error");
            return yield* diagnostics.value.machineBuilds;
          }),
        )
        .handle("changes", ({ query }) =>
          Effect.gen(function* () {
            yield* requireEnvironmentScope(AuthOrchestrationReadScope);
            yield* noStore;
            return yield* sourceRelation.changes(query.ref);
          }),
        )
        .handle("sourceRelation", ({ query }) =>
          Effect.gen(function* () {
            yield* requireEnvironmentScope(AuthOrchestrationReadScope);
            yield* noStore;
            return yield* sourceRelation.relation(query);
          }),
        )
        .handle("check", () =>
          Effect.gen(function* () {
            yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
            yield* noStore;
            return yield* updates.check;
          }),
        )
        .handle("download", ({ payload }) =>
          Effect.gen(function* () {
            yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
            yield* noStore;
            return yield* updates.download(payload);
          }),
        )
        .handle("downloadExact", ({ payload }) =>
          Effect.gen(function* () {
            yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
            yield* noStore;
            return yield* updates.downloadExact(payload);
          }),
        )
        .handle("install", ({ payload }) =>
          Effect.gen(function* () {
            yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
            yield* noStore;
            return yield* updates.install(payload);
          }),
        );
    }),
);
