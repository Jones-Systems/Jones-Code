/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// oxlint-disable effecttsgo/node-builtin-import -- Synthetic receipt fixtures hash their exact retained bytes.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  EnvironmentInternalError,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
} from "@t3tools/contracts/environmentHttp";
import {
  JonesDiagnosticUpdateState,
  projectInstallDiagnostics,
} from "@t3tools/contracts/jones/jonesUpdateDiagnostics";
import type { JonesUpdateState } from "@t3tools/contracts/jones/jonesUpdates";
import type { ServerSelfUpdateOutcome } from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { describe, expect, it as test, vi } from "vite-plus/test";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../../auth/http.ts";
import * as ServerConfig from "../../config.ts";
import * as SelfUpdate from "../../cloud/selfUpdate.ts";
import * as Launcher from "../../cloud/serviceLauncherClient.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "../../cloud/serviceProtocol.ts";
import * as Startup from "../../serverRuntimeStartup.ts";
import * as DesktopReceiver from "../../resourceTelemetry/DesktopTelemetryReceiver.ts";
import { InstallDiagnostics } from "./diagnostics.ts";
import { jonesUpdatesHttpApiLayer } from "./http.ts";
import * as JonesUpdates from "./service.ts";
import { unsupportedTargetOperations } from "./operations/operations.ts";
import * as UpdateAdmissionFence from "./UpdateAdmissionFence.ts";
import * as SourceRelation from "./sourceRelation.ts";
import { retainStagedSelection, selectionPath } from "./stagedSelection.ts";
import { createOperationLedger } from "./operations/ledger.ts";
import { createFleetHostStore } from "../fleetUpdates/store.ts";
import { JONES_OPERATION_RECEIPTS_HEADER } from "./serverCapability.ts";
import {
  QUALIFIED_RUNTIME_RECEIPT,
  decodeQualifiedRuntimeReceipt,
  qualifiedPayloadDigest,
  readQualifiedRuntimeReceipt,
  stageQualifiedRuntime,
  currentQualifiedRuntimeBinding,
  type QualifiedRuntimeReceipt,
} from "../cloud/qualifiedRuntime.ts";
import { assertStageNotRevoked, retireNativeStage } from "./stageRevocation.ts";
import {
  operationBinding,
  rejectUpdateOperation,
  reserveUpdateOperation,
  resolveUpdateOperation,
  publishUpdateOperationSettlement,
  writeUpdateOperationCause,
} from "./launcherOperation.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof NodeFSP>();
  return { ...original, unlink: vi.fn(original.unlink) };
});

class JonesUpdatesTestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.jonesUpdates,
) {}

it.layer(NodeServices.layer)("settlement service and native evidence", (it) => {
  it.effect.each([
    { supported: false, restoreStage: false },
    { supported: true, restoreStage: false },
    { supported: false, restoreStage: true },
    { supported: true, restoreStage: true },
    { supported: true, restoreStage: true, failRestore: true },
    { supported: true, restoreStage: false, qualifiedTarget: true },
  ])(
    "preserves settlement and plan ownership ($supported, $restoreStage, failed restore $failRestore, qualified target $qualifiedTarget)",
    ({ supported, restoreStage, failRestore, qualifiedTarget }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const temporary = yield* fs.makeTempDirectoryScoped({ prefix: "jones-settlement-http-" });
        const baseDir = yield* fs.realPath(temporary);
        const config = yield* ServerConfig.ServerConfig.pipe(
          Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
        );
        const version = "0.1.0-preview.20261022.1.1";
        const targetVersion = "0.1.0-preview.20261023.2.1";
        const active = `${baseDir}/runtime/versions/${version}`;
        yield* fs.makeDirectory(`${active}/client`, { recursive: true, mode: 0o700 });
        yield* fs.writeFileString(`${active}/t3`, "#!/bin/sh\nexit 0\n");
        yield* fs.chmod(`${active}/t3`, 0o700);
        yield* fs.writeFileString(`${active}/client/index.html`, "synthetic");
        yield* fs.makeDirectory(`${baseDir}/userdata`, { recursive: true });
        yield* fs.writeFileString(
          `${baseDir}/userdata/statev2.sqlite`,
          "synthetic unused database",
        );
        yield* fs.writeFileString(
          `${baseDir}/userdata/environment-id`,
          "synthetic-settlement-host",
        );
        const runtimeReceipt: QualifiedRuntimeReceipt = {
          protocol: 1,
          repository: "Jones-Systems/Jones-Code",
          channel: "jones-main",
          version,
          sourceSha: "a".repeat(40),
          sourceTree: "b".repeat(40),
          installedSourceSha: "c".repeat(40),
          runId: 1,
          runAttempt: 1,
          artifactId: 2,
          workflow: ".github/workflows/artifact-cli-linux.yml",
          artifactDigest: `sha256:${"d".repeat(64)}`,
          archiveSha256: "e".repeat(64),
          platform: "linux",
          architecture: "x64",
          payloadSha256: yield* Effect.promise(() => qualifiedPayloadDigest(active)),
        };
        const receiptPath = `${active}/${QUALIFIED_RUNTIME_RECEIPT}`;
        yield* fs.writeFileString(receiptPath, JSON.stringify(runtimeReceipt), { mode: 0o600 });
        expect((yield* fs.stat(receiptPath)).mode & 0o777).toBe(0o600);
        expect(
          decodeQualifiedRuntimeReceipt(JSON.parse(yield* fs.readFileString(receiptPath))),
        ).toEqual(runtimeReceipt);
        const installedReceipt = yield* Effect.promise(() =>
          readQualifiedRuntimeReceipt(
            baseDir,
            version,
            { platform: "linux", architecture: "x64" },
            { retainVerification: true },
          ),
        );
        expect(installedReceipt).toEqual(runtimeReceipt);
        const previousMigrationPlan = { pendingUpstream: [901], pendingJones: [902] };
        if (restoreStage) {
          const payloadDirectory = `${baseDir}/candidate`;
          yield* fs.makeDirectory(payloadDirectory);
          yield* fs.writeFileString(`${payloadDirectory}/t3`, "#!/bin/sh\nexit 0\n");
          yield* fs.chmod(`${payloadDirectory}/t3`, 0o700);
          const selection = yield* Effect.promise(async () => {
            const { protocol: _protocol, payloadSha256: _digest, ...metadata } = installedReceipt;
            const staged = await stageQualifiedRuntime({
              artifact: {
                ...metadata,
                version: targetVersion,
                sourceSha: "f".repeat(40),
                installedSourceSha: installedReceipt.sourceSha,
                payloadDirectory,
              },
              binding: await currentQualifiedRuntimeBinding(baseDir, version, {
                platform: "linux",
                architecture: "x64",
              }),
              host: { platform: "linux", architecture: "x64" },
              validate: async () => {},
            });
            await retainStagedSelection(staged);
            return staged;
          });
          if (failRestore) yield* fs.writeFileString(selectionPath(selection.binding), "{}");
        }
        const operationId = "11111111-1111-4111-8111-111111111111";
        const input = { operationId, requestId: "22222222-2222-4222-8222-222222222222" };
        const binding = {
          baseDir,
          dbPath: `${baseDir}/userdata/statev2.sqlite`,
          environmentId: "synthetic-settlement-host",
          currentVersion: version,
          targetVersion,
          expectedInstalledSource: "a".repeat(40),
          targetSource: "f".repeat(40),
          stagedHandle: "a".repeat(64),
        };
        yield* Effect.promise(() => reserveUpdateOperation(baseDir, operationId, binding));
        const ledger = `${baseDir}/runtime/jones-update-operations/${operationId}`;
        const failedBytes = JSON.stringify({ schema: 1, operationId, binding, status: "failed" });
        if (!failRestore) yield* fs.writeFileString(`${ledger}.outcome.json`, failedBytes);
        yield* fs.writeFileString(
          `${baseDir}/runtime/service-state.json`,
          JSON.stringify({ protocol: 4, activeVersion: version }),
        );
        const reservationBytes = yield* fs.readFileString(`${ledger}.json`);
        const digests = {
          reservationSha256: NodeCrypto.createHash("sha256").update(reservationBytes).digest("hex"),
          outcomeSha256: NodeCrypto.createHash("sha256").update(failedBytes).digest("hex"),
        };
        yield* Effect.promise(() =>
          writeUpdateOperationCause(baseDir, {
            schema: 1,
            operationId,
            step: "backup",
            code: "ENOSPC",
            message: "backup refused",
          }),
        );
        const calls: unknown[] = [];
        let response: "refused" | "settled" | "unknown" = "refused";
        let latestOutcome = {
          id: operationId,
          status: "failed" as const,
          fromVersion: version,
          targetVersion,
          reason: "launcher-restarted",
        };
        const targetOperations = failRestore === true || qualifiedTarget === true;
        const dependencies = Layer.mergeAll(
          ServerConfig.layer({ ...config, mode: "web" }),
          UpdateAdmissionFence.layer,
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(HostProcess.Architecture, "x64"),
          Layer.succeed(HostProcess.Arguments, ["synthetic", "unbundled-test.ts"]),
          Layer.succeed(HostProcess.IsExecutable, targetOperations),
          Layer.mock(SelfUpdate.ServerSelfUpdate)({
            update: () => Effect.die("No install in settlement test"),
            ...(targetOperations
              ? { installQualified: () => Effect.die("This fixture must not start an install") }
              : {}),
          }),
          Layer.mock(Startup.ServerRuntimeStartup)({}),
          Layer.mock(DesktopReceiver.DesktopTelemetryReceiver)({}),
          Layer.succeed(Launcher.ServiceLauncherClient, {
            managed: true,
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            currentVersion: version,
            qualifiedUpdateMigrationPlan: previousMigrationPlan,
            requiresQualifiedTrialGate: false,
            prepareTrial: () => Effect.undefined,
            prepareQualifiedTrial: () => Effect.die("No trial in settlement test"),
            requestUpdate: () => Effect.die("No install in settlement test"),
            ...(targetOperations
              ? {
                  qualifiedOperations: true,
                  qualifiedRetirement: true,
                  qualifiedStaging: true,
                  qualifiedUpdates: true,
                  qualifiedOutcomes: true,
                  reconcileUpdate: () => Effect.die("Readback must respect recorded acceptance"),
                  retireUpdate: () => Effect.die("A failed restore must never retire a stage"),
                }
              : {}),
            ...(supported ? { launcherVersion: "0.1.0", qualifiedSettlement: true } : {}),
            get qualifiedStartupOutcome() {
              return latestOutcome;
            },
            reconcileFailedUpdate: (request) =>
              Effect.gen(function* () {
                calls.push({ action: "reconcile", input: request });
                if (response === "unknown")
                  return yield* new Launcher.ServiceLauncherClientError({ operation: "timeout" });
                if (response === "refused")
                  return { result: "refused" as const, reason: "restore-pending" as const };
                yield* Effect.promise(() =>
                  publishUpdateOperationSettlement(baseDir, {
                    schema: 1,
                    operationId,
                    basis: "legacy-reconciled",
                    status: "failed",
                    settlement: "no-effect",
                    ...digests,
                    evidence: {
                      phaseAtFailure: "accepted",
                      nativeReason: "launcher-restarted",
                      candidateStarted: false,
                      activeVersion: version,
                      activeSourceSha: binding.expectedInstalledSource,
                      recoveryPayload: "absent",
                      restorePending: false,
                      cause: "backup refused",
                      writerLauncherVersion: "0.1.0",
                      recordedAt: "2026-10-23T00:00:00.000Z",
                    },
                  }),
                );
                return { result: "settled" as const };
              }),
            recordRetiredOperation: (request) =>
              Effect.sync(() => {
                calls.push({ action: "recordRetired", input: request });
                return { result: "refused" as const, reason: "retired-evidence-mismatch" as const };
              }),
          }),
        );
        if (qualifiedTarget) {
          const scopes = new Set([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]);
          const auth = Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
            effect.pipe(
              Effect.provideService(EnvironmentAuthenticatedPrincipal, {
                sessionId: AuthSessionId.make("synthetic-admission-session"),
                subject: "synthetic-admission-user",
                method: "bearer-access-token",
                scopes,
              }),
            ),
          );
          const routes = HttpApiBuilder.layer(JonesUpdatesTestApi).pipe(
            Layer.provide(jonesUpdatesHttpApiLayer),
            Layer.provide(JonesUpdates.layer.pipe(Layer.provide(dependencies))),
            Layer.provide(Layer.mock(SourceRelation.JonesSourceRelation)({})),
            Layer.provide(auth),
            Layer.provide(HttpServer.layerServices),
          );
          yield* Effect.acquireUseRelease(
            Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
            (app) =>
              Effect.promise(async () => {
                const root = "http://fixture/api/jones-updates";
                const post = async (path: string, body: unknown, status = 200) => {
                  const response = await app.handler(
                    new Request(`${root}/operations/${path}`, {
                      method: "POST",
                      headers: { "content-type": "application/json" },
                      body: JSON.stringify(body),
                    }),
                  );
                  expect(response.status).toBe(status);
                  if (status !== 200) return undefined;
                  expect(response.headers.get("cache-control")).toBe("no-store");
                  return response.json();
                };
                const state = await app.handler(new Request(root));
                expect(await state.json()).toMatchObject({
                  capability: { operations: 1, boundAdmission: 1 },
                });
                const legacy = {
                  operationId: NodeCrypto.randomUUID(),
                  environmentId: binding.environmentId,
                  expectedInstalledSource: binding.expectedInstalledSource,
                  action: { kind: "download-exact", targetSource: binding.targetSource },
                  correlation: {
                    planId: NodeCrypto.randomUUID(),
                    deviceKey: binding.environmentId,
                  },
                };
                const neverEnrolled = {
                  ...legacy,
                  operationId: NodeCrypto.randomUUID(),
                  action: { kind: "download-exact", targetSource: binding.expectedInstalledSource },
                };
                expect(await post("start", neverEnrolled)).toMatchObject({
                  ...neverEnrolled,
                  code: "already-installed",
                  phase: "refused",
                });
                const bound = { ...legacy, admission: { kind: "ordinary" } };
                await post("start", bound, 400);
                const fence = await post("v2/fence", bound);
                expect(fence).toMatchObject({ ...bound, phase: "fenced" });
                expect(fence).not.toHaveProperty("acceptedAt");

                const fleet = createFleetHostStore(baseDir);
                await fleet.editEnrollment(() => ({
                  enrollmentId: NodeCrypto.randomUUID(),
                  environmentId: EnvironmentId.make(binding.environmentId),
                  enabled: true,
                  continueRunningThreads: false,
                }));
                const newBound = { ...bound, operationId: NodeCrypto.randomUUID() };
                const refused = await post("v2/start", newBound);
                expect(refused).toMatchObject({
                  ...newBound,
                  phase: "refused",
                  code: "admission-route-changed",
                });
                expect(await post("v2/start", bound)).toEqual(fence);
                expect(await post("v2/start", newBound)).toEqual(refused);
                expect(
                  await post("start", { ...legacy, operationId: NodeCrypto.randomUUID() }),
                ).toMatchObject({
                  phase: "refused",
                  code: "admission-binding-required",
                });
                const read = {
                  environmentId: legacy.environmentId,
                  operationIds: [bound.operationId, newBound.operationId],
                };
                expect(await post("read", read)).toEqual({
                  receipts: [
                    { operationId: bound.operationId, receipt: fence },
                    { operationId: newBound.operationId, receipt: refused },
                  ],
                });
              }),
            (app) => Effect.promise(() => app.dispose()),
          );
          return;
        }
        if (failRestore) {
          const targetLedger = createOperationLedger(baseDir);
          const intent = {
            operationId,
            environmentId: EnvironmentId.make(binding.environmentId),
            expectedInstalledSource: binding.expectedInstalledSource,
            action: {
              kind: "install" as const,
              targetSource: binding.targetSource,
              stagedHandle: binding.stagedHandle,
              currentVersion: version,
            },
          };
          yield* Effect.promise(async () => {
            await targetLedger.accept(intent);
            await targetLedger.transition(operationId, (r) => ({ ...r, phase: "running" }));
            await targetLedger.transition(operationId, (r) => ({
              ...r,
              phase: "handed-off",
              updateId: operationId,
            }));
          });
          const provided = JonesUpdates.layer.pipe(Layer.provide(dependencies));
          const read = { environmentId: intent.environmentId, operationIds: [operationId] };
          const newInstall = { ...intent, operationId: NodeCrypto.randomUUID() };
          const outcome = yield* Effect.gen(function* () {
            const updates = yield* JonesUpdates.JonesUpdates;
            expect(updates.operationReceiptReadsSupported).toBe(true);
            expect(updates.fleetOperationsSupported).toBe(false);
            const state = yield* updates.state();
            expect(state?.phase).toBe("blocked");
            expect(state?.message).toContain("staged selection is invalid");
            expect(state?.capability).toEqual({
              check: false,
              download: false,
              install: false,
              reason: "blocked",
              operationReceipts: 1,
              progressHistory: 1,
              downloadProgress: 1,
            });
            const retained = (yield* updates.operationRead(read)).receipts[0]?.receipt;
            expect(retained).toMatchObject({
              operationId,
              updateId: operationId,
              phase: "handed-off",
            });
            expect(yield* updates.operationStart(intent)).toEqual(retained);
            expect(
              yield* updates.operationRead({ ...read, operationIds: [newInstall.operationId] }),
            ).toEqual({ receipts: [{ operationId: newInstall.operationId, receipt: null }] });
            expect(yield* updates.operationStart(newInstall)).toMatchObject({
              phase: "refused",
              code: "operation-admission-disabled",
            });
            const download = yield* updates.operationStart({
              ...newInstall,
              operationId: NodeCrypto.randomUUID(),
              action: { kind: "download-exact", targetSource: binding.targetSource },
            });
            expect(download).toMatchObject({
              phase: "refused",
              code: "operation-admission-disabled",
            });
            expect(download.acceptedAt).toBeUndefined();
            yield* fs.writeFileString(`${ledger}.outcome.json`, failedBytes);
            const refreshed = yield* updates.operationRead({
              ...read,
              refreshInstallOutcome: operationId,
            });
            expect(refreshed.receipts[0]?.receipt).toMatchObject({
              operationId,
              updateId: operationId,
              phase: "blocked",
              outcome: { status: "blocked", fromVersion: version, targetVersion },
            });
            return refreshed;
          }).pipe(Effect.provide(provided));
          yield* Effect.gen(function* () {
            const updates = yield* JonesUpdates.JonesUpdates;
            expect(updates.fleetOperationsSupported).toBe(false);
            expect((yield* updates.state())?.capability.operationReceipts).toBe(1);
            expect((yield* updates.state())?.capability.abandonStage).toBeUndefined();
            expect(yield* updates.operationRead(read)).toEqual(outcome);
            expect(yield* updates.operationStart(newInstall)).toMatchObject({
              phase: "refused",
              code: "operation-admission-disabled",
            });
            yield* fs.writeFileString(
              `${baseDir}/runtime/jones-operations/${operationId}.json`,
              "{",
            );
            expect(yield* Effect.flip(updates.operationRead(read))).toBeInstanceOf(
              EnvironmentInternalError,
            );
          }).pipe(Effect.provide(provided));
          return;
        }
        yield* Effect.gen(function* () {
          const updates = yield* JonesUpdates.JonesUpdates;
          expect((yield* updates.state())?.migrationPlan).toEqual(
            restoreStage ? undefined : previousMigrationPlan,
          );
          if (restoreStage) expect((yield* updates.state())?.phase).toBe("staged");
          expect(yield* updates.state()).toMatchObject({
            phase: restoreStage ? "staged" : "error",
            settlement: "none",
            cause: "backup refused",
            message: restoreStage
              ? "Downloaded and verified. Install is a separate action."
              : "Previous attempt needs reconciliation",
            childVersion: version,
            launcherSettlement: supported ? "supported" : "unsupported",
            launcherRefresh: supported ? "none" : "recommended",
          });
          if (!supported) expect((yield* updates.state())?.launcherVersion).toBeUndefined();
          const beforeReplacement = yield* updates.state();
          expect(
            (yield* updates.downloadExact({
              targetSource: binding.targetSource,
              replace: {
                stagedHandle: binding.stagedHandle,
                sourceSha: binding.targetSource,
                operationId,
                environmentId: EnvironmentId.make(binding.environmentId),
                currentVersion: version,
                expectedInstalledSource: binding.expectedInstalledSource,
              },
            })).message,
          ).toBe("Exact-source download is unavailable on this host.");
          expect(yield* updates.state()).toEqual(beforeReplacement);
          expect((yield* updates.reconcile(input)).settlementRefusal).toBe(
            supported ? "restore-pending" : "capability-unsupported",
          );
          const retired = { ...input, retiredLocation: "synthetic-retired/attempt" };
          expect((yield* updates.recordRetired(retired)).settlementRefusal).toBe(
            supported ? "retired-evidence-mismatch" : "capability-unsupported",
          );
          if (!supported) {
            expect(calls).toEqual([]);
            return;
          }
          expect(calls).toEqual([
            { action: "reconcile", input },
            { action: "recordRetired", input: retired },
          ]);
          response = "settled";
          const settled = yield* updates.reconcile({
            ...input,
            requestId: "33333333-3333-4333-8333-333333333333",
          });
          expect(settled).toMatchObject({
            settlement: "legacy-reconciled",
            updateId: operationId,
            outcome: { status: "blocked" },
            message: restoreStage
              ? "Downloaded and verified. Install is a separate action."
              : "Update did not start: backup refused. Nothing changed.",
          });
          if (restoreStage) {
            expect(settled.phase).toBe("staged");
            expect(settled.migrationPlan).toBeUndefined();
          }
          expect(settled.settlementRefusal).toBeUndefined();
          expect(yield* updates.state()).toEqual(settled);
          expect((yield* updates.reconcileOperation(operationId)).state).toBe("blocked");
          expect(
            (yield* updates.installForOperation({
              ...binding,
              environmentId: EnvironmentId.make(binding.environmentId),
              operationId,
            })).message,
          ).toBe("The operation is ambiguous or its immutable installation binding changed.");
          response = "unknown";
          const before = calls.length;
          expect((yield* updates.reconcile(input)).message).toContain("outcome is unknown");
          expect(calls.length).toBe(before + 1);
          expect(yield* fs.readFileString(`${ledger}.json`)).toBe(reservationBytes);
          expect(yield* fs.readFileString(`${ledger}.outcome.json`)).toBe(failedBytes);
          latestOutcome = { ...latestOutcome, id: "44444444-4444-4444-8444-444444444444" };
          const next = yield* updates.state();
          expect(next).toMatchObject({
            updateId: latestOutcome.id,
            settlement: "none",
            message: restoreStage
              ? "Downloaded and verified. Install is a separate action."
              : "Previous attempt needs reconciliation",
          });
          expect(next?.cause).toBeUndefined();
          expect(next?.settlementRefusal).toBeUndefined();
        }).pipe(Effect.provide(JonesUpdates.layer.pipe(Layer.provide(dependencies))));
      }),
  );
});

const nativeRecoveryFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  if (!(
    (platform === "darwin" && architecture === "arm64") ||
    (platform === "linux" && (architecture === "arm64" || architecture === "x64"))
  ))
    throw new Error("Native recovery fixture requires a qualified host.");
  const host = { platform, architecture };
  const workflow =
    platform === "darwin"
      ? ".github/workflows/artifact-cli-mac.yml"
      : ".github/workflows/artifact-cli-linux.yml";
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "jones-native-recovery-" });
  const baseDir = yield* fs.realPath(root);
  const config = yield* ServerConfig.ServerConfig.pipe(
    Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
  );
  const environmentId = EnvironmentId.make("synthetic-native-recovery");
  const version = "0.1.0-preview.20261126.1.1";
  const active = `${baseDir}/runtime/versions/${version}`;
  const candidate = `${baseDir}/candidate`;
  yield* fs.makeDirectory(active, { recursive: true, mode: 0o700 });
  yield* fs.makeDirectory(candidate);
  for (const directory of [active, candidate]) {
    yield* fs.writeFileString(`${directory}/t3`, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  }
  yield* fs.makeDirectory(`${baseDir}/userdata`, { recursive: true });
  yield* fs.writeFileString(config.dbPath, "synthetic unused database");
  yield* fs.writeFileString(config.environmentIdPath, environmentId);
  const activeMetadata = {
    repository: "Jones-Systems/Jones-Code",
    channel: "jones-main",
    platform,
    architecture,
    workflow,
    version,
    sourceSha: "a".repeat(40),
    sourceTree: "b".repeat(40),
    installedSourceSha: "c".repeat(40),
    runId: 1,
    runAttempt: 1,
    artifactId: 2,
    artifactDigest: `sha256:${"d".repeat(64)}`,
    archiveSha256: "e".repeat(64),
  } as const;
  const receipt: QualifiedRuntimeReceipt = {
    ...activeMetadata,
    protocol: 1,
    payloadSha256: yield* Effect.promise(() => qualifiedPayloadDigest(active, platform, workflow)),
  };
  yield* fs.writeFileString(`${active}/${QUALIFIED_RUNTIME_RECEIPT}`, JSON.stringify(receipt), {
    mode: 0o600,
  });
  const binding = yield* Effect.promise(() =>
    currentQualifiedRuntimeBinding(baseDir, version, host, {
      mode: "receipt",
      retainVerification: true,
    }),
  );
  const stage = (targetVersion: string, sourceSha: string) =>
    Effect.promise(() =>
      stageQualifiedRuntime({
        artifact: {
          ...activeMetadata,
          version: targetVersion,
          sourceSha,
          sourceTree: "e".repeat(40),
          installedSourceSha: activeMetadata.sourceSha,
          payloadDirectory: candidate,
        },
        binding,
        host,
        validate: async () => {},
      }),
    );
  const selection = yield* stage("0.1.0-preview.20261127.1.1", "f".repeat(40));
  yield* Effect.promise(() => retainStagedSelection(selection));
  yield* fs.writeFileString(
    `${baseDir}/runtime/service-state.json`,
    JSON.stringify({ protocol: 4, activeVersion: version }),
  );
  const layer = (
    launcher: Partial<Launcher.ServiceLauncherClient["Service"]> = {},
    getOutcome: () => ServerSelfUpdateOutcome | undefined = () => undefined,
  ) =>
    JonesUpdates.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerConfig.layer({ ...config, mode: "web" }),
          UpdateAdmissionFence.layer,
          Layer.succeed(HostProcess.IsExecutable, true),
          Layer.mock(SelfUpdate.ServerSelfUpdate)({
            update: () => Effect.die("Unexpected release install"),
            installQualified: () => Effect.die("Recovery must not dispatch Install"),
          }),
          Layer.mock(Startup.ServerRuntimeStartup)({}),
          Layer.mock(DesktopReceiver.DesktopTelemetryReceiver)({}),
          Layer.succeed(Launcher.ServiceLauncherClient, {
            managed: true,
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            currentVersion: version,
            requiresQualifiedTrialGate: false,
            qualifiedOperations: true,
            qualifiedRetirement: true,
            qualifiedStaging: true,
            qualifiedUpdates: true,
            qualifiedOutcomes: true,
            prepareTrial: () => Effect.undefined,
            prepareQualifiedTrial: () => Effect.die("Unexpected trial preparation"),
            requestUpdate: () => Effect.die("Unexpected launcher Install"),
            reconcileUpdate: () => Effect.die("Unexpected launcher query"),
            retireUpdate: () => Effect.die("Unexpected retirement"),
            ...launcher,
            get qualifiedStartupOutcome() {
              return getOutcome();
            },
          }),
        ),
      ),
    );
  return { baseDir, environmentId, version, selection, stage, layer };
});

it.layer(NodeServices.layer)("native stage recovery", (it) => {
  it.effect("holds enrollment through ambiguous ordered readback on a promoted child", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const f = yield* nativeRecoveryFixture;
      const next = yield* f.stage("0.1.0-preview.20261128.1.1", "9".repeat(40));
      const operationId = NodeCrypto.randomUUID();
      const enrollmentId = NodeCrypto.randomUUID();
      let outcome: ServerSelfUpdateOutcome | undefined;
      let blocked = true;
      const reconcileUpdate = vi.fn((id: string) =>
        blocked
          ? Effect.fail(new Launcher.ServiceLauncherClientError({ operation: "timeout" }))
          : Effect.promise(() => resolveUpdateOperation(f.baseDir, id, undefined)),
      );
      yield* Effect.gen(function* () {
        const updates = yield* JonesUpdates.JonesUpdates;
        const pendingPath = `${selectionPath(f.selection.binding)}.replacement`;
        yield* fs.writeFileString(
          pendingPath,
          JSON.stringify({
            schema: 2,
            operationId,
            previous: f.selection,
            next,
            authority: {
              kind: "automatic-leader",
              followerEnrollmentId: enrollmentId,
              continueRunningThreads: false,
              leader: {
                committedSource: next.receipt.sourceSha,
                committedTree: next.receipt.sourceTree,
                publishedAt: "2026-11-28T18:00:00.000Z",
              },
            },
          }),
          { mode: 0o600 },
        );
        const guard = updates.guardAutomaticStageRetirementAuthority(enrollmentId);
        expect(yield* guard).toMatchObject({ safe: false });
        expect(reconcileUpdate).not.toHaveBeenCalled();
        outcome = {
          id: NodeCrypto.randomUUID(),
          fromVersion: "0.1.0-preview.20261125.1.1",
          targetVersion: f.version,
          status: "committed",
        };
        expect(yield* guard).toMatchObject({ safe: false });
        blocked = false;
        expect(yield* guard).toEqual({ safe: true });
        expect(reconcileUpdate.mock.calls).toEqual([[operationId], [operationId]]);
        expect(yield* fs.exists(pendingPath)).toBe(true);
        expect(yield* fs.exists(selectionPath(f.selection.binding))).toBe(true);
      }).pipe(
        Effect.provide(
          f.layer({ requiresQualifiedTrialGate: true, reconcileUpdate }, () => outcome),
        ),
      );
    }),
  );

  it.effect("adopts the exact rejected stage only after the qualified trial commits", () =>
    Effect.gen(function* () {
      const f = yield* nativeRecoveryFixture;
      const operationId = NodeCrypto.randomUUID();
      const successorId = NodeCrypto.randomUUID();
      const binding = operationBinding(f.selection);
      const fleet = createFleetHostStore(f.baseDir);
      yield* Effect.promise(async () => {
        await fleet.editOperation(operationId, () => ({
          input: {
            operationId,
            enrollmentId: NodeCrypto.randomUUID(),
            environmentId: f.environmentId,
            targetSource: binding.targetSource,
            expectedInstalledSource: binding.expectedInstalledSource,
          },
          phase: "blocked",
          currentVersion: f.version,
          continueRunningThreads: false,
          stagedHandle: binding.stagedHandle,
        }));
        await reserveUpdateOperation(f.baseDir, operationId, binding);
        await rejectUpdateOperation(f.baseDir, operationId, undefined, "Synthetic refusal");
      });
      let outcome: ServerSelfUpdateOutcome | undefined;
      const adoptRejectedStage = {
        ...binding,
        operationId,
        sourceTree: f.selection.receipt.sourceTree,
      };
      const input = {
        operationId: successorId,
        targetSource: binding.targetSource,
        adoptRejectedStage,
      };
      yield* Effect.gen(function* () {
        const updates = yield* JonesUpdates.JonesUpdates;
        expect(yield* updates.stageExact(input)).toMatchObject({ phase: "blocked" });
        outcome = {
          id: NodeCrypto.randomUUID(),
          fromVersion: "0.1.0-preview.20261125.1.1",
          targetVersion: f.version,
          status: "committed",
        };
        expect(
          yield* updates.stageExact({
            ...input,
            adoptRejectedStage: { ...adoptRejectedStage, sourceTree: "b".repeat(40) },
          }),
        ).toMatchObject({ phase: "blocked" });
        expect(yield* updates.stageExact(input)).toMatchObject({
          phase: "staged",
          stagedHandle: binding.stagedHandle,
          message: "The exact verified stage is ready to install.",
        });
        expect(yield* updates.reconcileOperation(operationId)).toMatchObject({
          state: "rejected",
          operationId,
        });
        expect(yield* updates.reconcileOperation(successorId)).toEqual({
          state: "absent",
          operationId: successorId,
        });
      }).pipe(Effect.provide(f.layer({ requiresQualifiedTrialGate: true }, () => outcome)));
    }),
  );

  it.effect.each(["owned", "unowned"] as const)(
    "restores only a plan-owned Abandon after a crash before pointer unlink (%s)",
    (ownership) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const f = yield* nativeRecoveryFixture;
        const operationId = NodeCrypto.randomUUID();
        const planId = NodeCrypto.randomUUID();
        const binding = operationBinding(f.selection);
        const ledger = createOperationLedger(f.baseDir);
        const pointer = selectionPath(f.selection.binding);
        const input = {
          operationId,
          planId,
          environmentId: f.environmentId,
          stagedHandle: binding.stagedHandle,
          confirmed: true,
        } as const;
        const receipt = yield* Effect.promise(async () => {
          await ledger.accept({
            operationId,
            environmentId: f.environmentId,
            expectedInstalledSource: binding.expectedInstalledSource,
            action: { kind: "download-exact", targetSource: binding.targetSource },
            correlation: { planId, deviceKey: f.environmentId },
          });
          await ledger.transition(operationId, (r) => ({ ...r, phase: "running" }));
          await ledger.transition(operationId, (r) => ({ ...r, phase: "adopting" }));
          return ledger.transition(operationId, (r) => ({
            ...r,
            phase: "completed",
            staged: {
              stagedHandle: binding.stagedHandle,
              sourceSha: binding.targetSource,
              sourceTree: f.selection.receipt.sourceTree,
              artifactId: f.selection.receipt.artifactId,
              version: f.selection.receipt.version,
              createdByOperation: true,
            },
          }));
        });
        const retireUpdate: NonNullable<
          Launcher.ServiceLauncherClient["Service"]["retireUpdate"]
        > = (request) =>
          Effect.tryPromise({
            try: () => retireNativeStage(f.baseDir, f.version, undefined, request),
            catch: () => new Launcher.ServiceLauncherClientError({ operation: "timeout" }),
          }).pipe(Effect.as({ retired: true }));
        const retire = vi.fn(retireUpdate);
        const original = yield* Effect.promise(() =>
          vi.importActual<typeof NodeFSP>("node:fs/promises"),
        );
        yield* Effect.acquireUseRelease(
          Effect.sync(() =>
            vi
              .mocked(NodeFSP.unlink)
              .mockImplementation((path) =>
                path === pointer
                  ? Promise.reject(new Error("Stopped before unlinking the retired pointer"))
                  : original.unlink(path),
              ),
          ),
          () =>
            Effect.gen(function* () {
              const updates = yield* JonesUpdates.JonesUpdates;
              expect(yield* updates.abandonStage(input)).toMatchObject({ receipt: null });
              expect(retire).toHaveBeenCalledTimes(1);
            }).pipe(Effect.provide(f.layer({ retireUpdate: retire }))),
          () => Effect.sync(() => vi.mocked(NodeFSP.unlink).mockImplementation(original.unlink)),
        );
        const retained = yield* fs.readFileString(pointer);
        yield* Effect.promise(async () => {
          await expect(assertStageNotRevoked(f.baseDir, f.selection.stagedHandle)).rejects.toThrow(
            "durably retired",
          );
          expect(await ledger.read(operationId)).toEqual(receipt);
        });
        if (ownership === "unowned")
          yield* fs.writeFileString(
            `${f.baseDir}/runtime/jones-operations/${operationId}.json`,
            JSON.stringify({ ...receipt, correlation: undefined }),
          );

        yield* Effect.gen(function* () {
          const updates = yield* JonesUpdates.JonesUpdates;
          const state = yield* updates.state();
          const install = {
            environmentId: f.environmentId,
            stagedHandle: binding.stagedHandle,
            currentVersion: f.version,
          };
          expect(yield* updates.install(install)).toMatchObject({ phase: "blocked" });
          if (ownership === "unowned") {
            expect(state?.capability.install).toBe(false);
            expect(state?.capability.abandonStage).toBeUndefined();
            expect(yield* updates.abandonStage(input)).toMatchObject({ receipt: null });
            expect(yield* fs.readFileString(pointer)).toBe(retained);
            expect(retire).toHaveBeenCalledTimes(1);
            return;
          }
          expect(state?.stagedHandle).toBeUndefined();
          expect(state?.capability.abandonStage).toBe(1);
          expect(yield* fs.exists(pointer)).toBe(false);
          expect(retire).toHaveBeenCalledTimes(2);
          expect(retire.mock.calls[1]).toEqual(retire.mock.calls[0]);
          expect(
            yield* updates.abandonStage({ ...input, planId: NodeCrypto.randomUUID() }),
          ).toMatchObject({ receipt: null });
          expect(yield* updates.abandonStage(input)).toMatchObject({
            receipt: {
              ...receipt,
              stageRetiredAt: expect.any(String),
              updatedAt: expect.any(String),
            },
          });
          expect(retire).toHaveBeenCalledTimes(3);
          expect(retire.mock.calls[2]).toEqual(retire.mock.calls[0]);
        }).pipe(Effect.provide(f.layer({ retireUpdate: retire })));
      }),
  );
});

const unusedService = <A>(): A =>
  new Proxy({} as object, {
    get(_target, key) {
      throw new Error(`Ordinary Release must not invoke native update operation ${String(key)}`);
    },
  }) as A;

it.layer(NodeServices.layer)("Jones update Release compatibility", (it) => {
  it.effect.each(["web", "desktop"] as const)(
    "ordinary Release %s host returns absent Jones state without displacing Release updates",
    (mode) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "jones-release-http-" });
        const config = yield* ServerConfig.ServerConfig.pipe(
          Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
        );
        const authenticate: EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"] =
          () =>
            Effect.succeed({
              sessionId: AuthSessionId.make("jones-release-http"),
              subject: "synthetic-release-user",
              method: "browser-session-cookie",
              scopes: [AuthOrchestrationReadScope],
            });
        const auth = new Proxy(unusedService<EnvironmentAuth.EnvironmentAuth["Service"]>(), {
          get(target, key) {
            return key === "authenticateHttpRequest" ? authenticate : Reflect.get(target, key);
          },
        });
        const updates = JonesUpdates.layer.pipe(
          Layer.provide(UpdateAdmissionFence.layer),
          Layer.provide(ServerConfig.layer({ ...config, mode })),
          Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
          Layer.provide(Layer.succeed(HostProcess.Architecture, "x64")),
          Layer.provide(
            Layer.succeed(
              SelfUpdate.ServerSelfUpdate,
              unusedService<SelfUpdate.ServerSelfUpdate["Service"]>(),
            ),
          ),
          Layer.provide(
            Layer.succeed(
              Startup.ServerRuntimeStartup,
              unusedService<Startup.ServerRuntimeStartup["Service"]>(),
            ),
          ),
          Layer.provide(
            Layer.succeed(
              DesktopReceiver.DesktopTelemetryReceiver,
              unusedService<DesktopReceiver.DesktopTelemetryReceiver["Service"]>(),
            ),
          ),
          Layer.provide(
            Layer.succeed(Launcher.ServiceLauncherClient, {
              managed: false,
              protocol: undefined,
              requiresQualifiedTrialGate: false,
              prepareQualifiedTrial: () =>
                Effect.die("Release state must not prepare a qualified trial"),
              requestUpdate: () => Effect.die("Release state must not request Install"),
              prepareTrial: () => Effect.undefined,
            }),
          ),
        );
        const routes = HttpApiBuilder.layer(JonesUpdatesTestApi).pipe(
          Layer.provide(
            jonesUpdatesHttpApiLayer.pipe(
              Layer.provide(
                Layer.succeed(
                  SourceRelation.JonesSourceRelation,
                  unusedService<SourceRelation.JonesSourceRelation["Service"]>(),
                ),
              ),
            ),
          ),
          Layer.provide(AuthHttp.layerAuthenticatedAuth),
          Layer.provide(Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth)),
          Layer.provide(updates),
          Layer.provideMerge(
            HttpPlatform.layer.pipe(
              Layer.provideMerge(NodeServices.layer),
              Layer.provideMerge(Etag.layerWeak),
            ),
          ),
          Layer.provide(NodeServices.layer),
        );
        yield* Effect.acquireUseRelease(
          Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
          (app) =>
            Effect.promise(async () => {
              const response = await app.handler(
                new Request("http://fixture/api/jones-updates", {
                  headers: { cookie: "synthetic-release-session=fixture" },
                }),
              );
              expect(response.status).toBe(200);
              expect(await response.json()).toBeNull();
              expect(response.headers.get("cache-control")).toBe("no-store");
              const receipt = await app.handler(
                new Request("http://fixture/api/jones-updates/operations/read", {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    cookie: "synthetic-release-session=fixture",
                  },
                  body: JSON.stringify({
                    environmentId: "synthetic-release-host",
                    operationIds: ["11111111-1111-4111-8111-111111111111"],
                  }),
                }),
              );
              expect(receipt.status).toBe(500);
              expect(receipt.headers.get(JONES_OPERATION_RECEIPTS_HEADER)).toBe("unsupported");
              expect(await receipt.json()).toMatchObject({ code: "internal_error" });
            }),
          (app) => Effect.promise(() => app.dispose()),
        );
      }),
  );
});

function fixture(
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  extra: Partial<JonesUpdateState> = {},
) {
  const calls: unknown[] = [];
  const state: JonesUpdateState = {
    ...extra,
    source: "jones-actions",
    channel: "jones-main",
    phase: "staged",
    capability: extra.capability ?? {
      check: true,
      download: true,
      install: false,
      reason: "bootstrap-required",
    },
    stagedHandle: "11111111-1111-4111-8111-111111111111",
    currentVersion: "0.0.0-preview.20261002.100",
    environmentId: EnvironmentId.make("synthetic-environment"),
  };
  const record = (action: string, input?: unknown) =>
    Effect.sync(() => {
      calls.push({ action, input });
      return state;
    });
  const unavailable = (action: string, input: unknown, run: () => Promise<never>) =>
    Effect.tryPromise({
      try: () => {
        calls.push({ action, input });
        return run();
      },
      catch: () =>
        new EnvironmentInternalError({
          code: "internal_error",
          reason: "internal_error",
          traceId: "synthetic-operation-unavailable",
        }),
    });
  const service = Layer.succeed(JonesUpdates.JonesUpdates, {
    operationStart: (input) =>
      unavailable("operationStart", input, () => unsupportedTargetOperations.start(input)),
    operationStartBound: (input) =>
      unavailable("operationStartBound", input, () => unsupportedTargetOperations.start(input)),
    operationStop: (input) =>
      unavailable("operationStop", input, () => unsupportedTargetOperations.stop(input)),
    operationFence: (input) =>
      unavailable("operationFence", input, () => unsupportedTargetOperations.fence(input)),
    operationFenceBound: (input) =>
      unavailable("operationFenceBound", input, () => unsupportedTargetOperations.fence(input)),
    operationRead: (input) =>
      Effect.sync(() => {
        calls.push({ action: "operationRead", input });
        return {
          receipts: input.operationIds.map((operationId) => ({ operationId, receipt: null })),
        };
      }),
    abandonStage: (input) =>
      Effect.promise(() => {
        calls.push({ action: "abandonStage", input });
        return unsupportedTargetOperations.abandonStage(input);
      }),
    recoverCleanup: (input) =>
      Effect.promise(() => {
        calls.push({ action: "recoverCleanup", input });
        return unsupportedTargetOperations.recoverCleanup(input);
      }),
    recoveryPreflight: (input) =>
      Effect.suspend(() => {
        calls.push({ action: "recoveryPreflight", input });
        return Effect.fail(
          new EnvironmentInternalError({
            code: "internal_error",
            reason: "internal_error",
            traceId: "preflight-unsupported",
          }),
        );
      }),
    fleetOperationsSupported: false,
    operationReceiptReadsSupported: true,
    refreshPolicy: Effect.undefined,
    retireStagedOperation: () => Effect.succeed({ retired: false }),
    guardAutomaticStageRetirementAuthority: () => Effect.succeed({ safe: true }),
    state: (after) => record("state", after),
    check: record("check"),
    download: (input) => record("download", input),
    downloadExact: (input) => record("downloadExact", input),
    prepareNative: (input) => record("prepareNative", input),
    prepareQuit: Effect.sync(() => {
      calls.push({ action: "prepareQuit", input: undefined });
      return { prepared: true, threadCount: 2 };
    }),
    install: (input) => record("install", input),
    reconcile: (input) => record("reconcile", input),
    recordRetired: (input) => record("recordRetired", input),
    stageExact: (input) => record("stageExact", input),
    installForOperation: (input) => record("installForOperation", input),
    reconcileOperation: (operationId) => Effect.succeed({ state: "absent" as const, operationId }),
  });
  const relation = Layer.succeed(SourceRelation.JonesSourceRelation, {
    changes: (ref) =>
      Effect.sync(() => {
        calls.push({ action: "changes", input: ref });
        return { status: "unmerged" as const, changes: [] };
      }),
    relation: (pair) =>
      Effect.sync(() => {
        calls.push({ action: "sourceRelation", input: pair });
        return {
          repository: "Jones-Systems/Jones-Code" as const,
          ...pair,
          relation: "ahead" as const,
          observedAt: "2026-10-20T00:00:00.000Z",
        };
      }),
  });
  const auth = Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
    effect.pipe(
      Effect.provideService(EnvironmentAuthenticatedPrincipal, {
        sessionId: AuthSessionId.make("synthetic-session"),
        subject: "synthetic-user",
        method: "bearer-access-token",
        scopes: new Set(scopes),
      }),
    ),
  );
  const diagnostics = Layer.succeed(InstallDiagnostics, {
    machineBuilds: Effect.succeed({
      environmentId: EnvironmentId.make("fixture"),
      server: { version: "1", sha: null },
      desktop: null,
      installed: null,
    }),
    read: (input) =>
      Effect.sync(() => {
        calls.push({ action: "diagnostics", input });
        return {
          schema: 1 as const,
          capturedAt: "2026-12-08T12:00:00Z",
          source: "live" as const,
          warnings: [],
          host: { platform: "linux", architecture: "arm64" },
          fleet: null,
          updateState: projectInstallDiagnostics(JonesDiagnosticUpdateState, state) ?? null,
          operations: [],
          preparationJobs: [],
        };
      }),
  });
  const routes = HttpApiBuilder.layer(JonesUpdatesTestApi).pipe(
    Layer.provide(
      jonesUpdatesHttpApiLayer.pipe(Layer.provide(Layer.mergeAll(service, relation, diagnostics))),
    ),
    Layer.provide(auth),
    Layer.provide(HttpServer.layerServices),
  );
  return { ...HttpRouter.toWebHandler(routes), calls, state };
}

describe("qualified update HTTP authority and decoding", () => {
  test("serves no-store install diagnostics with orchestration:read and validates filters", async () => {
    const id = "10000000-0000-4000-8000-000000000001";
    const url = "http://fixture/api/jones-updates/diagnostics";
    const denied = fixture([AuthOrchestrationOperateScope]);
    const allowed = fixture([AuthOrchestrationReadScope], { message: "Bearer fixture-secret" });
    try {
      expect((await denied.handler(new Request(url))).status).toBe(403);
      expect(denied.calls).toEqual([]);
      expect((await allowed.handler(new Request(`${url}?operationId=bad`))).status).toBe(400);
      const response = await allowed.handler(
        new Request(
          `${url}?device=Mini&peerEnvironmentId=mini&operationId=${id}&planId=${id}&includePlan=false`,
        ),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(allowed.calls).toEqual([
        {
          action: "diagnostics",
          input: {
            device: "Mini",
            peerEnvironmentId: "mini",
            operationId: id,
            planId: id,
            includePlan: false,
          },
        },
      ]);
      const body = await response.text();
      expect(JSON.parse(body)).toMatchObject({
        schema: 1,
        source: "live",
        updateState: { phase: "staged", message: "[redacted]" },
      });
      expect(body).not.toMatch(/stagedHandle|fixture-secret/);
    } finally {
      await allowed.dispose();
      await denied.dispose();
    }
  });

  test("requires operate scope for empty-body quit preparation and returns no-store", async () => {
    for (const scopes of [[], ["orchestration:read"], ["orchestration:operate"]] as const) {
      const app = fixture(scopes);
      try {
        const response = await app.handler(
          new Request("http://fixture/api/jones-updates/prepare-quit", { method: "POST" }),
        );
        const permitted = scopes.some((scope) => scope === "orchestration:operate");
        expect(response.status).toBe(permitted ? 200 : 403);
        expect(app.calls).toEqual(permitted ? [{ action: "prepareQuit", input: undefined }] : []);
        if (permitted) {
          expect(response.headers.get("cache-control")).toBe("no-store");
          expect(await response.json()).toEqual({ prepared: true, threadCount: 2 });
        }
      } finally {
        await app.dispose();
      }
    }
  });

  const reconciliation = {
    operationId: "11111111-1111-4111-8111-111111111111",
    requestId: "22222222-2222-4222-8222-222222222222",
  };
  test("gates reconciliation and operator-only retirement independently", async () => {
    for (const scopes of [[], ["orchestration:operate"], ["environment:maintain"]] as const) {
      const app = fixture(scopes);
      try {
        for (const [action, input, permitted] of [
          ["reconcile", reconciliation, scopes.some((scope) => scope === "orchestration:operate")],
          [
            "record-retired",
            { ...reconciliation, retiredLocation: "synthetic-retired/attempt" },
            scopes.some((scope) => scope === "environment:maintain"),
          ],
        ] as const) {
          const before = app.calls.length;
          const response = await app.handler(
            new Request(`http://fixture/api/jones-updates/${action}`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(input),
            }),
          );
          expect(response.status).toBe(permitted ? 200 : 403);
          expect(app.calls.length).toBe(before + (permitted ? 1 : 0));
          if (permitted) {
            expect(response.headers.get("cache-control")).toBe("no-store");
            expect(await response.json()).toEqual(app.state);
            expect(app.calls.at(-1)).toEqual({
              action: action === "reconcile" ? action : "recordRetired",
              input,
            });
          }
        }
      } finally {
        await app.dispose();
      }
    }
  });

  test("rejects malformed reconciliation IDs and retirement locations before dispatch", async () => {
    const app = fixture(["orchestration:operate", "environment:maintain"]);
    try {
      for (const [action, input] of [
        ["reconcile", { ...reconciliation, operationId: "../attempt" }],
        ["reconcile", { operationId: reconciliation.operationId }],
        ["reconcile", { ...reconciliation, requestId: "not-a-uuid" }],
        ["record-retired", reconciliation],
        ["record-retired", { ...reconciliation, retiredLocation: "a".repeat(1025) }],
      ] as const) {
        const response = await app.handler(
          new Request(`http://fixture/api/jones-updates/${action}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(input),
          }),
        );
        expect(response.status).toBe(400);
      }
      expect(app.calls).toEqual([]);
    } finally {
      await app.dispose();
    }
  });

  test("round trips fixed download, install, and native preparation attempt inputs with no-store", async () => {
    const app = fixture(["orchestration:read", "orchestration:operate"]);
    try {
      const download = { artifactId: 101, sourceSha: "a".repeat(40) };
      const downloadExact = { targetSource: "b".repeat(40) };
      const replacement = {
        ...downloadExact,
        replace: {
          stagedHandle: app.state.stagedHandle,
          sourceSha: "c".repeat(40),
          operationId: "11111111-1111-4111-8111-111111111111",
          environmentId: app.state.environmentId,
          currentVersion: app.state.currentVersion,
          expectedInstalledSource: "a".repeat(40),
        },
      };
      const install = {
        stagedHandle: app.state.stagedHandle,
        environmentId: app.state.environmentId,
        currentVersion: app.state.currentVersion,
        continueRunningThreads: true,
      };
      const preparation = {
        stagedHandle: "b".repeat(64),
        transactionId: "c".repeat(64),
        environmentId: app.state.environmentId,
        currentVersion: app.state.currentVersion,
      };
      for (const [action, input] of [
        ["download", download],
        ["download-exact", downloadExact],
        ["download-exact", replacement],
        ["install", install],
        ["prepare-native", preparation],
      ] as const) {
        const response = await app.handler(
          new Request(`http://fixture/api/jones-updates/${action}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(input),
          }),
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.json()).toEqual(app.state);
      }
      expect(app.calls).toEqual([
        { action: "download", input: download },
        { action: "downloadExact", input: downloadExact },
        { action: "downloadExact", input: replacement },
        { action: "install", input: install },
        { action: "prepareNative", input: preparation },
      ]);
    } finally {
      await app.dispose();
    }
  });

  test("rejects malformed install and missing preparation attempt before calling the service", async () => {
    const app = fixture(["orchestration:operate"]);
    try {
      const response = await app.handler(
        new Request("http://fixture/api/jones-updates/install", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ stagedHandle: 123, environmentId: "synthetic-environment" }),
        }),
      );
      expect(response.status).toBe(400);
      const preparation = await app.handler(
        new Request("http://fixture/api/jones-updates/prepare-native", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            stagedHandle: "b".repeat(64),
            environmentId: app.state.environmentId,
            currentVersion: app.state.currentVersion,
          }),
        }),
      );
      expect(preparation.status).toBe(400);
      // A version string or abbreviated commit never selects an exact source.
      for (const targetSource of ["0.1.0-preview.20261019.1.1", "b".repeat(12), "B".repeat(40)]) {
        const exact = await app.handler(
          new Request("http://fixture/api/jones-updates/download-exact", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ targetSource }),
          }),
        );
        expect(exact.status).toBe(400);
      }
      expect(app.calls).toEqual([]);
    } finally {
      await app.dispose();
    }
  });

  test("requires operate scope for every mutation while allowing read-only state", async () => {
    const app = fixture(["orchestration:read"]);
    try {
      const input = {
        stagedHandle: app.state.stagedHandle,
        environmentId: app.state.environmentId,
        currentVersion: app.state.currentVersion,
      };
      for (const action of ["check", "download", "download-exact", "prepare-native", "install"]) {
        const response = await app.handler(
          new Request(`http://fixture/api/jones-updates/${action}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(
              action === "download"
                ? { artifactId: 101, sourceSha: "a".repeat(40) }
                : action === "download-exact"
                  ? { targetSource: "a".repeat(40) }
                  : action === "prepare-native"
                    ? { ...input, stagedHandle: "b".repeat(64), transactionId: "c".repeat(64) }
                    : input,
            ),
          }),
        );
        expect(response.status).toBe(403);
      }
      expect(app.calls).toEqual([]);
      const response = await app.handler(new Request("http://fixture/api/jones-updates?after=2"));
      expect(response.status).toBe(200);
      expect(app.calls).toEqual([{ action: "state", input: 2 }]);
    } finally {
      await app.dispose();
    }
  });

  test("serves the progress record on the read-scope long-poll, stamped at response time", async () => {
    const progress = {
      schema: 1 as const,
      kind: "install" as const,
      phase: "prep" as const,
      stepIndex: 1,
      stepCount: 6,
      stepKey: "verify-runtime",
      stepLabel: "Verifying the selected runtime",
      stepStartedAt: "2026-11-10T00:00:00.000Z",
      startedAt: "2026-11-10T00:00:00.000Z",
      updatedAt: "2026-11-10T00:00:00.000Z",
      reportedAt: "2026-11-10T00:00:00.000Z",
    };
    const app = fixture(["orchestration:read"], {
      progress,
      lastCheck: { at: "2026-11-10T00:00:00.000Z", outcome: "succeeded" },
    });
    try {
      const response = await app.handler(new Request("http://fixture/api/jones-updates?after=2"));
      expect(response.status).toBe(200);
      const body = (await response.json()) as JonesUpdateState;
      // The fixture record was last stamped long before this response.
      expect(body.progress).toEqual({ ...progress, reportedAt: expect.any(String) });
      expect(body.progress?.reportedAt).not.toBe(progress.reportedAt);
      expect(body.lastCheck).toEqual({ at: "2026-11-10T00:00:00.000Z", outcome: "succeeded" });
    } finally {
      await app.dispose();
    }
  });

  test("change and build reads need only read scope and reject arbitrary refs", async () => {
    const app = fixture(["orchestration:read"]);
    try {
      const get = (path: string) =>
        app.handler(new Request("http://fixture/api/jones-updates/" + path));
      for (const path of ["changes?ref=pr-24", "machine-builds"]) {
        const response = await get(path);
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
      }
      expect((await get("changes?ref=main")).status).toBe(400);
      expect(app.calls).toEqual([{ action: "changes", input: "pr-24" }]);
    } finally {
      await app.dispose();
    }
  });

  test("serves exact-pair source relation with read scope only and no-store", async () => {
    const base = "a".repeat(40),
      head = "b".repeat(40);
    const app = fixture(["orchestration:read"]);
    try {
      const response = await app.handler(
        new Request(`http://fixture/api/jones-updates/source-relation?base=${base}&head=${head}`),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        repository: "Jones-Systems/Jones-Code",
        base,
        head,
        relation: "ahead",
        observedAt: "2026-10-20T00:00:00.000Z",
      });
      expect(app.calls).toEqual([{ action: "sourceRelation", input: { base, head } }]);
    } finally {
      await app.dispose();
    }
  });

  test("rejects malformed or unauthorized source relation reads before calling the service", async () => {
    const base = "a".repeat(40);
    const app = fixture(["orchestration:read"]);
    try {
      for (const query of [
        `base=${base}`,
        `base=${base}&head=${base.slice(0, 7)}`,
        `base=${base}&head=${"B".repeat(40)}`,
        `base=${base}&head=repos%2Fother%2Frepo`,
      ]) {
        const response = await app.handler(
          new Request(`http://fixture/api/jones-updates/source-relation?${query}`),
        );
        expect(response.status).toBe(400);
      }
      expect(app.calls).toEqual([]);
    } finally {
      await app.dispose();
    }
    const unscoped = fixture([]);
    try {
      const response = await unscoped.handler(
        new Request(
          `http://fixture/api/jones-updates/source-relation?base=${base}&head=${"b".repeat(40)}`,
        ),
      );
      expect(response.status).toBe(403);
      expect(unscoped.calls).toEqual([]);
    } finally {
      await unscoped.dispose();
    }
  });
});

describe("durable operation HTTP scopes", () => {
  const environmentId = EnvironmentId.make("synthetic-environment");
  const operationId = "11111111-1111-4111-8111-111111111111";
  const original = {
    operationId,
    environmentId,
    expectedInstalledSource: "a".repeat(40),
    action: { kind: "download-exact" as const, targetSource: "b".repeat(40) },
    correlation: {
      planId: "33333333-3333-4333-8333-333333333333",
      deviceKey: "synthetic-service-host",
    },
  };
  const bound = { ...original, admission: { kind: "ordinary" } };

  test("separates read from operate and returns no-store for operation endpoints", async () => {
    for (const scopes of [[], ["orchestration:read"], ["orchestration:operate"]] as const) {
      const app = fixture(scopes);
      try {
        for (const [path, action, payload, read] of [
          ["operations/start", "operationStart", original, false],
          ["operations/v2/start", "operationStartBound", bound, false],
          [
            "operations/stop",
            "operationStop",
            { operationId, environmentId, stopId: "22222222-2222-4222-8222-222222222222" },
            false,
          ],
          ["operations/fence", "operationFence", original, false],
          ["operations/v2/fence", "operationFenceBound", bound, false],
          [
            "operations/abandon-stage",
            "abandonStage",
            {
              operationId,
              environmentId,
              planId: original.correlation.planId,
              stagedHandle: "stage",
              confirmed: true,
            },
            false,
          ],
          [
            "operations/read",
            "operationRead",
            { environmentId, operationIds: [operationId] },
            true,
          ],
          [
            "recovery-preflight",
            "recoveryPreflight",
            {
              environmentId,
              stagedHandle: "stage",
              currentVersion: "old",
              expectedInstalledSource: "a".repeat(40),
            },
            false,
          ],
        ] as const) {
          const permitted = scopes.some(
            (scope) => scope === (read ? "orchestration:read" : "orchestration:operate"),
          );
          const count = app.calls.length;
          const response = await app.handler(
            new Request(`http://fixture/api/jones-updates/${path}`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(payload),
            }),
          );
          const unsupported =
            action === "recoveryPreflight" ||
            action === "operationStop" ||
            action.startsWith("operationStart") ||
            action.startsWith("operationFence");
          expect(response.status).toBe(permitted ? (unsupported ? 500 : 200) : 403);
          expect(app.calls.slice(count)).toEqual(permitted ? [{ action, input: payload }] : []);
          if (permitted) expect(response.headers.get("cache-control")).toBe("no-store");
        }
      } finally {
        await app.dispose();
      }
    }
  });

  test("requires operate as well as read for exact install refresh", async () => {
    const input = {
      environmentId,
      operationIds: [operationId],
      refreshInstallOutcome: operationId,
    };
    for (const scopes of [
      ["orchestration:read"],
      ["orchestration:operate"],
      ["orchestration:read", "orchestration:operate"],
    ] as const) {
      const capability = {
        check: false,
        download: false,
        install: false,
        operationReceipts: 1,
      } as const;
      const app = fixture(scopes, { capability });
      try {
        const response = await app.handler(
          new Request("http://fixture/api/jones-updates/operations/read", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(input),
          }),
        );
        expect(response.status).toBe(scopes.length === 2 ? 200 : 403);
        expect(response.headers.get(JONES_OPERATION_RECEIPTS_HEADER)).toBe(
          scopes.length === 2 ? "supported" : null,
        );
        expect(app.calls).toEqual(scopes.length === 2 ? [{ action: "operationRead", input }] : []);
        if (scopes.some((scope) => scope === "orchestration:read")) {
          const status = await app.handler(new Request("http://fixture/api/jones-updates"));
          expect(status.status).toBe(200);
          expect(await status.json()).toMatchObject({ capability });
        }
      } finally {
        await app.dispose();
      }
    }
  });

  test("requires read and operate scopes plus explicit recovery confirmation", async () => {
    const input = {
      environmentId,
      operationId,
      jobId: "22222222-2222-4222-8222-222222222222",
      recoveryToken: "33333333-3333-4333-8333-333333333333",
      confirmed: true,
    };
    for (const scopes of [
      ["orchestration:read"],
      ["orchestration:operate"],
      ["orchestration:read", "orchestration:operate"],
    ] as const) {
      const app = fixture(scopes);
      const send = (confirmed: boolean) =>
        app.handler(
          new Request("http://fixture/api/jones-updates/operations/recover-cleanup", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ...input, confirmed }),
          }),
        );
      try {
        const response = await send(true);
        expect(response.status).toBe(scopes.length === 2 ? 200 : 403);
        if (scopes.length === 2) {
          expect(response.headers.get("cache-control")).toBe("no-store");
          expect(await response.json()).toEqual({ recoveredCleanup: null });
          expect((await send(false)).status).toBe(400);
        }
        expect(app.calls).toEqual(scopes.length === 2 ? [{ action: "recoverCleanup", input }] : []);
      } finally {
        await app.dispose();
      }
    }
  });

  test("requires the original fence intent and reports unsupported without a receipt", async () => {
    const app = fixture(["orchestration:operate"]);
    try {
      const { expectedInstalledSource: _source, ...withoutSource } = original;
      const { action: _action, ...withoutAction } = original;
      for (const payload of [
        { operationId, environmentId },
        withoutSource,
        withoutAction,
        { ...original, expectedInstalledSource: "a".repeat(7) },
      ]) {
        const response = await app.handler(
          new Request("http://fixture/api/jones-updates/operations/fence", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          }),
        );
        expect(response.status).toBe(400);
      }
      expect(app.calls).toEqual([]);
      const { correlation: _correlation, ...withoutCorrelation } = bound;
      for (const path of ["operations/v2/start", "operations/v2/fence"]) {
        for (const payload of [original, withoutCorrelation]) {
          const response = await app.handler(
            new Request(`http://fixture/api/jones-updates/${path}`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(payload),
            }),
          );
          expect(response.status).toBe(400);
        }
      }
      expect(app.calls).toEqual([]);
      for (const action of [
        original.action,
        { kind: "download", artifactId: 101, sourceSha: "b".repeat(40) },
        {
          kind: "install",
          stagedHandle: "synthetic-stage",
          currentVersion: "old",
          targetSource: "b".repeat(40),
        },
      ]) {
        const payload = { ...original, action };
        const response = await app.handler(
          new Request("http://fixture/api/jones-updates/operations/fence", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          }),
        );
        expect(response.status).toBe(500);
        expect(response.headers.get("cache-control")).toBe("no-store");
        const error = await response.json();
        expect(error).toMatchObject({ code: "internal_error" });
        expect(error).not.toHaveProperty("operationId");
        expect(app.calls.at(-1)).toEqual({ action: "operationFence", input: payload });
      }
    } finally {
      await app.dispose();
    }
  });
});
