/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
// oxlint-disable effecttsgo/node-builtin-import -- Tests write synthetic native journals under one owned fixture directory.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { FleetHostError } from "@t3tools/contracts/jones/fleet-updates";
import type { JonesInstallPlan } from "@t3tools/contracts/jones/installPlan";
import {
  INSTALL_STATUS_TOOL,
  type JonesInstallDiagnosticsReport,
} from "@t3tools/contracts/jones/jonesUpdateDiagnostics";
import type { JonesUpdateState } from "@t3tools/contracts/jones/jonesUpdates";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { PeerLink } from "@t3tools/contracts/peerLink";
import { readPrivateJson, replacePrivateJson } from "@t3tools/shared/jones/privateJournal";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { describe, expect, it } from "@effect/vitest";
import { onTestFinished, vi } from "vite-plus/test";
import * as Config from "../../config.ts";
import * as Environment from "../../environment/ServerEnvironment.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as PeerClient from "../../peer/PeerMcpClient.ts";
import { FleetUpdates } from "../fleetUpdates/service.ts";
import { peerTransportFailures } from "../peerTransport/PeerMcpTransport.ts";
import {
  formatHostInstallDiagnostics,
  InstallDiagnostics,
  layer,
  readHostInstallDiagnostics,
} from "./diagnostics.ts";
import {
  publishJonesUpdateProgress,
  publishJonesUpdateProgressHistory,
  startProgress,
} from "./progress.ts";
import { JonesUpdates } from "./service.ts";

const laptop = EnvironmentId.make("fixture-laptop");
const mini = EnvironmentId.make("fixture-mini");
const unknown = EnvironmentId.make("fixture-unlinked");
const at = "2026-12-08T12:00:00.000Z";
const oldAt = "2026-12-07T12:00:00.000Z";
const operationId = "10000000-0000-4000-8000-000000000001";
const jobId = "10000000-0000-4000-8000-000000000002";
const olderId = "10000000-0000-4000-8000-000000000003";
const planId = "10000000-0000-4000-8000-000000000004";
const archiveId = "10000000-0000-4000-8000-000000000005";
const enrollmentId = "10000000-0000-4000-8000-000000000006";
const directiveId = "10000000-0000-4000-8000-000000000007";
const sha = "a".repeat(40);
const target = "b".repeat(40);
const proof = "f".repeat(64);
const signedUrl = "https://private.invalid/artifact?sig=fixture-signed-secret";
const handle = "10000000-0000-4000-8000-000000000008";
const token = "fixture-recovery-token";
const receipt = {
  protocol: 1 as const,
  operationId,
  jobId,
  environmentId: mini,
  expectedInstalledSource: sha,
  phase: "held" as const,
  code: "cleanup-unconfirmed",
  acceptedAt: at,
  updatedAt: at,
  action: {
    kind: "install" as const,
    targetSource: target,
    currentVersion: "1",
    stagedHandle: handle,
  },
  message: "Preparation exit or cleanup is unproved",
  recoveryToken: token,
};
const state: JonesUpdateState = {
  source: "jones-actions",
  channel: "jones-main",
  environmentId: mini,
  capability: { check: true, download: true, install: true },
  phase: "blocked",
  currentVersion: "1",
  stagedHandle: handle,
  operation: receipt,
  message: `Artifact request failed at ${signedUrl}`,
};
const plan: JonesInstallPlan = {
  schema: 1,
  planId,
  revision: 1,
  createdAt: at,
  origin: "update-button",
  from: { version: "1" },
  target: {
    repository: "Jones-Systems/Jones-Code",
    sourceSha: target,
    sourceTree: target,
    version: "2",
  },
  laptop: { environmentId: laptop, operations: [] },
  devices: [
    {
      environmentId: mini,
      label: "Mini",
      operations: [],
      addedAt: at,
      membership: "selected",
      route: "operations",
    },
    {
      environmentId: unknown,
      label: "Test server",
      operations: [],
      addedAt: at,
      membership: "selected",
      route: "operations",
    },
  ],
};
const enrollment = {
  environmentId: mini,
  enrollmentId,
  enabled: true,
  continueRunningThreads: false,
};
const directive = {
  directiveId,
  enrollmentId,
  mode: "manual-review" as const,
  targetSource: target,
  targetTree: target,
  issuedAt: at,
  leaderAtIssue: null,
};
const offlineDesktop = () => Promise.reject(new Error("Desktop socket fixture unavailable"));

async function fixture() {
  const baseDir = await NodeFSP.mkdtemp(
    NodePath.join(NodeOS.tmpdir(), "jones-install-diagnostics-"),
  );
  onTestFinished(() => NodeFSP.rm(baseDir, { recursive: true }));
  const write = async (path: string, value: unknown) => {
    const file = NodePath.join(baseDir, "runtime", path);
    await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true, mode: 0o700 });
    await replacePrivateJson(file, value, 1 << 20);
  };
  return { baseDir, write };
}

describe("retained install diagnostics", () => {
  it.effect.each([
    { message: '{"recoveryToken":"opaque-value"}', expected: "[redacted]" },
    { message: '{"access_token":"opaque-value"}', expected: "[redacted]" },
    { message: "mount=/Users/mjones/private", expected: "[host path omitted]" },
    { message: "path:/tmp/stage", expected: "[host path omitted]" },
    { message: "/dev/disk4", expected: "/dev/disk4" },
    { message: "device=/dev/disk4", expected: "device=/dev/disk4" },
    { message: '{"device":"/dev/disk4"}', expected: '{"device":"/dev/disk4"}' },
  ])("sanitizes host update message $message", ({ message, expected }) =>
    Effect.gen(function* () {
      const { baseDir } = yield* Effect.promise(fixture);
      const report = yield* readHostInstallDiagnostics(
        { includePlan: false },
        { baseDir, updateState: { ...state, message } },
      );
      expect(report.updateState?.message).toBe(expected);
    }),
  );

  it.effect(
    "reads a live hold and projects selected preparation evidence without private bodies or handles",
    () =>
      Effect.gen(function* () {
        const { baseDir, write } = yield* Effect.promise(fixture);
        yield* Effect.promise(() => write(`jones-operations/${operationId}.json`, receipt));
        yield* Effect.promise(() =>
          write(`jones-operations/${olderId}.json`, {
            ...receipt,
            operationId: olderId,
            updatedAt: oldAt,
          }),
        );
        yield* Effect.promise(() =>
          write(`jones-preparation/jobs/${jobId}/request.json`, {
            protocol: 1,
            jobId,
            baseDir,
            deadlineMs: 5000,
            processGroup: true,
            job: {
              kind: "verify",
              host: { platform: "darwin", architecture: "arm64" },
              activeVersion: "1",
              stagedHandle: handle,
            },
          }),
        );
        yield* Effect.promise(() =>
          write(`jones-preparation/jobs/${jobId}/result.json`, {
            protocol: 1,
            jobId,
            ok: false,
            error: { name: "Error", message: signedUrl, reason: "verification-failed" },
          }),
        );
        const launch = {
          schema: 1,
          jobId,
          kind: "verify",
          state: "started",
          worker: { pid: 841, processGroup: 841 },
        };
        yield* Effect.promise(() => write(`jones-preparation/lifecycle/${jobId}.json`, launch));
        yield* Effect.promise(() =>
          write(`jones-preparation/lifecycle/${jobId}.effects.json`, {
            schema: 1,
            jobId,
            pid: 841,
            phase: "native-effects",
            device: "/dev/disk17",
          }),
        );
        yield* Effect.promise(() =>
          write(`jones-preparation-recovery/${jobId}.json`, {
            schema: 1,
            planSha256: proof,
            releasedSha256: proof,
            proofSha256: proof,
            disposition: "native-effects-disjoint",
            original: { lifecycle: launch, request: { token } },
            inventory: ["/Volumes/Private"],
            orphanedAttachment: { device: "/dev/disk17", entities: ["/dev/disk17s1"] },
          }),
        );
        const probePid = vi.fn(() => {
          throw Object.assign(new Error(), { code: "ESRCH" });
        });
        const report = yield* Effect.suspend(() =>
          readHostInstallDiagnostics(
            { operationId, includePlan: false },
            {
              baseDir,
              updateState: state,
              liveHost: { environmentId: mini, label: "Mini" },
              probePid,
            },
          ),
        );
        expect(probePid).toHaveBeenCalledWith(841, 0);
        expect(report).toMatchObject({
          source: "live",
          host: { environmentId: mini, version: "1" },
          updateState: { phase: "blocked", message: "[redacted]" },
          operations: [{ operationId, phase: "held", code: "cleanup-unconfirmed" }],
          preparationJobs: [
            {
              jobId,
              kind: "verify",
              requestPresent: true,
              processGroup: true,
              lifecycle: {
                state: "started",
                worker: { pid: 841, processGroup: 841, alive: false },
              },
              result: { ok: false, error: { name: "Error", message: "[redacted]" } },
              effects: { phase: "native-effects", device: "/dev/disk17" },
              recovery: {
                proofSha256: proof,
                orphanedAttachment: { device: "/dev/disk17", entityCount: 1 },
              },
            },
          ],
        });
        const output = JSON.stringify(report);
        for (const privateValue of [
          token,
          handle,
          signedUrl,
          "recoveryToken",
          "stagedHandle",
          "/Volumes/Private",
          "/dev/disk17s1",
          baseDir,
        ])
          expect(output).not.toContain(privateValue);
        expect(formatHostInstallDiagnostics(report)).toContain("PID 841 (absent)");
        for (const error of [undefined, "EPERM", "EINVAL"]) {
          const snapshot = yield* Effect.suspend(() =>
            readHostInstallDiagnostics(
              { includePlan: false },
              {
                baseDir,
                probePid: () => {
                  if (error) throw Object.assign(new Error(), { code: error });
                },
              },
            ),
          );
          expect(snapshot.operations.map((operation) => operation.operationId)).toEqual([
            operationId,
            olderId,
          ]);
          expect(snapshot.preparationJobs[0]?.lifecycle?.worker?.alive).toBe(
            error === "EINVAL" ? null : true,
          );
        }
      }),
  );

  it.effect(
    "uses the retained Desktop journal, matches labels and IDs, and reads progress history and fleet files",
    () =>
      Effect.gen(function* () {
        const { baseDir, write } = yield* Effect.promise(fixture);
        const profile = "fixture-desktop";
        const profileHash = NodeCrypto.createHash("sha256").update(profile).digest("hex");
        yield* Effect.promise(() =>
          write("jones-active-install.json", {
            protocol: 1,
            owner: "desktop",
            profile,
            version: "1",
            environmentId: laptop,
          }),
        );
        yield* Effect.promise(() =>
          write(`jones-install-plan/desktop-${profileHash}/plan.json`, {
            schema: 3,
            documentRevision: 2,
            current: plan,
            last: { ...plan, planId: olderId, dismissedAt: at },
            older: [{ ...plan, planId: archiveId, dismissedAt: oldAt }],
          }),
        );
        const latest = startProgress("install", at, { operationId });
        const earlier = {
          ...startProgress("download", oldAt, { operationId: olderId }),
          phase: "failed" as const,
        };
        yield* Effect.promise(() => publishJonesUpdateProgress(baseDir, latest));
        yield* Effect.promise(() => publishJonesUpdateProgressHistory(baseDir, [earlier]));
        for (const device of ["mInI", mini]) {
          const report = yield* Effect.suspend(() =>
            readHostInstallDiagnostics(
              { device, planId: archiveId },
              {
                baseDir,
                platform: "darwin",
                desktopRead: offlineDesktop,
              },
            ),
          );
          expect(report).toMatchObject({
            source: "disk_fallback",
            updateState: null,
            progress: { operationId },
            progressHistory: [{ operationId: olderId }],
            installPlan: {
              source: "disk_fallback",
              matchedDevice: { environmentId: mini, label: "Mini" },
              last: { planId: archiveId, devices: [{ environmentId: mini }] },
            },
            peerDiagnostics: { targetEnvironmentId: mini, status: "unavailable" },
          });
          expect(report.installPlan?.current).toBeUndefined();
        }
        expect(
          yield* Effect.suspend(() =>
            readHostInstallDiagnostics(
              { device: "Laptop" },
              { baseDir, platform: "darwin", desktopRead: offlineDesktop },
            ),
          ),
        ).toMatchObject({
          installPlan: { matchedDevice: { environmentId: laptop, label: "Laptop" } },
        });
        yield* Effect.promise(() =>
          write("jones-fleet/enrollment.json", { ...enrollment, environmentId: laptop }),
        );
        yield* Effect.promise(() =>
          write("jones-fleet/follower.json", {
            schema: 1,
            directive,
            leader: {
              enrollmentId,
              committedSource: target,
              committedTree: target,
              publishedAt: at,
              revision: proof,
            },
            operation: null,
            lastAutomaticActivationAt: null,
          }),
        );
        expect(
          yield* Effect.suspend(() =>
            readHostInstallDiagnostics({ includePlan: false }, { baseDir, platform: "darwin" }),
          ),
        ).toMatchObject({
          fleet: {
            enrollment: { environmentId: laptop },
            follower: { leaderReport: { revision: proof }, planDirective: { directiveId } },
          },
        });
        expect(
          yield* Effect.promise(() =>
            readPrivateJson(
              NodePath.join(baseDir, "runtime", "jones-fleet", "enrollment.json"),
              4096,
            ),
          ),
        ).toMatchObject({ environmentId: laptop });
        expect(
          yield* Effect.promise(() =>
            NodeFSP.readdir(NodePath.join(baseDir, "runtime", "jones-fleet")),
          ),
        ).toEqual(["enrollment.json", "follower.json"]);
      }),
  );

  it.effect(
    "uses Desktop IPC as the plan source and reports a missing journal without creating files",
    () =>
      Effect.gen(function* () {
        const { baseDir } = yield* Effect.promise(fixture);
        const desktopRead = vi.fn(async () => ({
          version: 1 as const,
          requestId: operationId,
          ok: true as const,
          result: {
            state: {
              schema: 1 as const,
              view: { complete: false },
              current: plan,
              last: null,
              laptop: { observedAt: at, activationBlocked: false },
            },
          },
        }));
        const report = yield* Effect.suspend(() =>
          readHostInstallDiagnostics({}, { baseDir, platform: "darwin", desktopRead }),
        );
        expect(report.installPlan).toMatchObject({ source: "desktop_ipc", current: { planId } });
        const missing = yield* Effect.suspend(() =>
          readHostInstallDiagnostics(
            {},
            { baseDir, platform: "darwin", desktopRead: offlineDesktop },
          ),
        );
        expect(missing).toMatchObject({
          source: "unavailable",
          installPlan: { source: "unavailable" },
        });
        expect(yield* Effect.promise(() => NodeFSP.readdir(baseDir))).toEqual([]);
      }),
  );
});

const peerReport: JonesInstallDiagnosticsReport = {
  schema: 1,
  capturedAt: at,
  source: "live",
  warnings: [],
  host: { environmentId: mini, platform: "darwin", architecture: "arm64" },
  updateState: null,
  fleet: null,
  operations: [],
  preparationJobs: [],
};

describe("linked install diagnostics", () => {
  it.effect(
    "reports the server and desktop separately and only uses this machine's active manifest",
    () =>
      Effect.gen(function* () {
        const { baseDir, write } = yield* Effect.promise(fixture);
        const source = { repository: "Jones-Systems/Jones-Code" as const, sha, tree: sha };
        const config = yield* Config.ServerConfig.pipe(
          Effect.provide(
            Config.ServerConfig.layerTest(baseDir, baseDir).pipe(Layer.provide(NodeServices.layer)),
          ),
        );
        const dependencies = Layer.mergeAll(
          Layer.succeed(Config.ServerConfig, { ...config, mode: "desktop" }),
          Layer.mock(Environment.ServerEnvironment)({
            getDescriptor: Effect.succeed({
              environmentId: laptop,
              label: "Laptop",
              platform: { os: "darwin", arch: "arm64" },
              serverVersion: "2",
              jonesSource: source,
              capabilities: { repositoryIdentity: false },
            }),
          }),
          Layer.mock(JonesUpdates)({
            operationReceiptReadsSupported: true,
            fleetOperationsSupported: true,
            state: () =>
              Effect.succeed({
                ...state,
                environmentId: laptop,
                currentVersion: "3",
                installedSource: { ...source, sha: target },
              }),
          }),
          Layer.mock(FleetUpdates)({}),
          Layer.mock(PeerLinks.PeerLinks)({}),
          Layer.mock(PeerClient.PeerMcpClient)({}),
        );
        const read = Effect.flatMap(InstallDiagnostics, (service) => service.machineBuilds).pipe(
          Effect.provide(layer.pipe(Layer.provide(dependencies))),
        );
        const manifest = {
          protocol: 1,
          owner: "desktop",
          version: "3",
          sourceSha: target,
          sourceTree: sha,
        };
        yield* Effect.promise(() =>
          write("jones-active-install.json", { ...manifest, environmentId: mini }),
        );
        expect(yield* read).toEqual({
          environmentId: laptop,
          server: { version: "2", sha },
          desktop: { version: "3", sha: target },
          installed: null,
        });
        yield* Effect.promise(() =>
          write("jones-active-install.json", { ...manifest, environmentId: laptop }),
        );
        expect((yield* read).installed).toBe(target);
      }),
  );

  it.effect(
    "binds the exact unexpired link and returns peer failures alongside the local report",
    () =>
      Effect.gen(function* () {
        const { baseDir } = yield* Effect.promise(fixture);
        const call = vi.fn();
        const link: PeerLink = {
          environmentId: mini,
          label: "Mini",
          urls: ["https://private.invalid"],
          access: "read-only",
          linkedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
          expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00Z"),
          lastReachedAt: null,
          lastError: null,
        };
        const dependencies = Layer.mergeAll(
          Config.ServerConfig.layerTest(baseDir, baseDir).pipe(Layer.provide(NodeServices.layer)),
          Layer.mock(Environment.ServerEnvironment)({
            getDescriptor: Effect.succeed({
              environmentId: laptop,
              label: "Laptop",
              platform: { os: "darwin", arch: "arm64" },
              serverVersion: "2",
              capabilities: { repositoryIdentity: false },
            }),
          }),
          Layer.mock(JonesUpdates)({
            state: () => Effect.succeed(null),
            operationReceiptReadsSupported: true,
            fleetOperationsSupported: true,
          }),
          Layer.mock(FleetUpdates)({
            inspectStatus: () =>
              Effect.fail(new FleetHostError({ reason: "storage", message: "fixture" })),
          }),
          Layer.mock(PeerLinks.PeerLinks)({
            enabled: Effect.succeed(true),
            currentGeneration: () => Effect.succeedSome("exact-link-binding"),
            names: Effect.succeed([{ environmentId: mini, label: "Mini" }]),
            get: (id) => Effect.succeed(id === mini ? Option.some(link) : Option.none()),
          }),
          Layer.mock(PeerClient.PeerMcpClient)({ call }),
        );
        const read = (
          input: Parameters<InstallDiagnostics["Service"]["read"]>[0],
          fenced = false,
        ) =>
          Effect.suspend(() =>
            Effect.flatMap(InstallDiagnostics, (service) =>
              service.read(
                { ...input, includePlan: false },
                {
                  fenced,
                  limits: { runtimeMode: "approval-required", interactionMode: "default" },
                },
              ),
            ).pipe(Effect.provide(layer.pipe(Layer.provide(dependencies)))),
          );
        call.mockReturnValueOnce(Effect.succeed(peerReport));
        expect(yield* read({ device: "MINI", operationId })).toMatchObject({
          source: "live",
          host: { environmentId: laptop },
          peerDiagnostics: { targetEnvironmentId: mini, status: "ok", report: peerReport },
        });
        expect(call).toHaveBeenLastCalledWith(
          expect.objectContaining({
            environmentId: mini,
            tool: INSTALL_STATUS_TOOL,
            expectedGeneration: "exact-link-binding",
            recordLinkMetadata: false,
            arguments: { operationId, includePlan: false },
          }),
        );
        call.mockReturnValueOnce(
          Effect.fail(
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `Unknown tool: ${INSTALL_STATUS_TOOL}`,
            }),
          ),
        );
        expect(yield* read({ peerEnvironmentId: mini })).toMatchObject({
          peerDiagnostics: { status: "unsupported_peer" },
        });
        call.mockReturnValueOnce(
          Effect.fail(peerTransportFailures.unreachable("Test remote unavailable")),
        );
        expect(yield* read({ peerEnvironmentId: mini })).toMatchObject({
          peerDiagnostics: { status: "unreachable" },
        });
        expect(yield* read({ device: "mini" }, true)).toMatchObject({
          peerDiagnostics: { status: "fenced" },
        });
        expect(yield* read({ peerEnvironmentId: unknown })).toMatchObject({
          peerDiagnostics: { status: "unlinked" },
        });
        expect(call).toHaveBeenCalledTimes(3);
      }),
  );
});
