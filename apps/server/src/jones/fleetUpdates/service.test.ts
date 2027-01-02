/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { vi } from "vite-plus/test";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as TestClock from "effect/testing/TestClock";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  ClientActivityClientId,
  type BackgroundPolicySnapshot,
} from "@t3tools/contracts/background";
import { AuthSessionId, EnvironmentId, RpcClientId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import {
  FLEET_UPDATES_HTTP_BASE,
  type FleetEnrollment,
  type FleetHostOperation,
  type FleetStageInput,
} from "@t3tools/contracts/jones/fleet-updates";
import type { JonesUpdateState } from "@t3tools/contracts/jones/jonesUpdates";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../../auth/http.ts";
import { BackgroundPolicy } from "../../background/BackgroundPolicy.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { TerminalManager } from "../../terminal/Manager.ts";
import {
  AUTOMATIC_ACTIVATION_SPACING_MS,
  QUIET_INPUT_IDLE_MS,
  type HostWorkSnapshot,
} from "../updates/followerPolicy.ts";
import type { OvernightDecision } from "../unattendedUpdates/policy.ts";
import { fleetUpdatesHttpApiLayer } from "./http.ts";
import { FollowerLauncherAdmission, guardFollowerLauncher } from "./launcherAdmission.ts";
import { makeFleetQuietSignals, type FleetQuietSignals } from "./quietSignals.ts";
import {
  FleetUpdates,
  FOLLOWER_STAGE_RETRY_MS,
  makeFleetUpdates,
  type FleetHostUpdater,
} from "./service.ts";
import { createFleetHostStore, FleetFollowerRecord, read, type FleetHostStore } from "./store.ts";

const environmentId = EnvironmentId.make("fleet-host");
const enrollment: FleetEnrollment = {
  environmentId,
  enrollmentId: "11111111-1111-4111-8111-111111111111",
  enabled: true,
  continueRunningThreads: false,
};
const input: FleetStageInput = {
  operationId: "22222222-2222-4222-8222-222222222222",
  enrollmentId: enrollment.enrollmentId,
  environmentId,
  expectedInstalledSource: "a".repeat(40),
  targetSource: "b".repeat(40),
};
const installedSource: NonNullable<JonesUpdateState["installedSource"]> = {
  repository: "Jones-Systems/Jones-Code",
  sha: input.expectedInstalledSource,
  tree: "e".repeat(40),
};
const sourceBindingFailures = ["changed", "unknown", "unavailable"] as const;
const failedSourceState = (
  update: JonesUpdateState,
  failure: (typeof sourceBindingFailures)[number],
): JonesUpdateState | null => {
  if (failure === "unavailable") return null;
  const { installedSource: _installedSource, ...withoutSource } = update;
  return failure === "unknown"
    ? withoutSource
    : { ...update, installedSource: { ...installedSource, sha: "d".repeat(40) } };
};

/** A host where nobody has typed for the whole quiet window and nothing is running. */
const quietHost = (): FleetQuietSignals & {
  work: Effect.Effect<HostWorkSnapshot | "unavailable">;
  set: (patch: Partial<{ lastInputAt: number; runningTerminals: number }>) => void;
  setWork: (work: HostWorkSnapshot | "unavailable") => void;
} => {
  let lastInputAt = -QUIET_INPUT_IDLE_MS;
  let runningTerminals = 0;
  let work: HostWorkSnapshot | "unavailable" = {
    activeRuns: 0,
    unheldQueuedRuns: 0,
    processEffects: 0,
    backgroundTasks: 0,
    pendingRequests: [],
  };
  return {
    lastInputAt: Effect.sync(() => lastInputAt),
    runningTerminals: Effect.sync(() => runningTerminals),
    work: Effect.sync(() => work),
    set: (patch) => {
      lastInputAt = patch.lastInputAt ?? lastInputAt;
      runningTerminals = patch.runningTerminals ?? runningTerminals;
    },
    setWork: (next) => {
      work = next;
    },
  };
};

const fixture = (
  options: {
    readonly relation?: Parameters<typeof makeFleetUpdates>[0]["relation"];
    readonly store?: FleetHostStore;
    readonly readWork?: FleetQuietSignals["work"];
    readonly resolveDispatch?: Parameters<typeof makeFleetUpdates>[0]["resolveDispatch"];
    readonly overnight?: Parameters<typeof makeFleetUpdates>[0]["overnight"];
  } = {},
) =>
  Effect.gen(function* () {
    let savedEnrollment: FleetEnrollment | null = null;
    let follower: FleetFollowerRecord | null = null;
    const operations = new Map<string, FleetHostOperation>();
    const store: FleetHostStore = options.store ?? {
      readEnrollment: async () => savedEnrollment,
      editEnrollment: async (change) => (savedEnrollment = await change(savedEnrollment)),
      readOperation: async (id) => operations.get(id) ?? null,
      editOperation: async (id, change) => {
        const next = change(operations.get(id) ?? null);
        operations.set(id, next);
        return next;
      },
      readFollower: async () => follower,
      withConfirmedOperationRoute: (admit) => admit(savedEnrollment, follower),
      editFollower: async (change) => (follower = change(follower)),
      transactFollower: async (change) => {
        const { record, result } = change(follower, savedEnrollment);
        follower = record;
        return result;
      },
    };
    const quiet = quietHost();
    let update: JonesUpdateState = {
      source: "jones-actions",
      channel: "jones-main",
      phase: "available",
      capability: { check: true, download: true, install: true },
      currentVersion: "old-version",
      environmentId,
      installedSource,
    };
    let native: Effect.Success<ReturnType<FleetHostUpdater["reconcileOperation"]>> | undefined;
    const install = vi.fn<FleetHostUpdater["installForOperation"]>((request) =>
      Effect.sync(() => {
        expect(operations.get(request.operationId)).toMatchObject({
          phase: "dispatching",
          input: {
            operationId: request.operationId,
            environmentId: request.environmentId,
            expectedInstalledSource: request.expectedInstalledSource,
            targetSource: request.targetSource,
          },
          currentVersion: request.currentVersion,
          stagedHandle: request.stagedHandle,
        });
        native = { state: "pending", operationId: request.operationId, binding: request };
        return { ...update, phase: "installing" };
      }),
    );
    const retireStaged = vi.fn<FleetHostUpdater["retireStagedOperation"]>(() =>
      Effect.succeed({ retired: true }),
    );
    const guardAutomaticStageRetirementAuthority = vi.fn<
      FleetHostUpdater["guardAutomaticStageRetirementAuthority"]
    >(() => Effect.succeed({ safe: true }));
    const refreshPolicy = vi.fn(() => undefined);
    const replaceExact = vi.fn<FleetHostUpdater["downloadExact"]>(({ targetSource, replace }) =>
      Effect.gen(function* () {
        if (replace === undefined) throw new Error("Expected the exact old stage binding.");
        const retired = yield* retireStaged({
          operationId: replace.operationId,
          environmentId: replace.environmentId,
          currentVersion: replace.currentVersion,
          expectedInstalledSource: replace.expectedInstalledSource,
          targetSource: replace.sourceSha,
          stagedHandle: replace.stagedHandle,
        });
        if (!retired.retired)
          return {
            ...update,
            phase: "blocked" as const,
            ...(retired.reason === undefined ? {} : { message: retired.reason }),
          };
        const staged = yield* updates.stageExact({
          targetSource,
          operationId: replace.operationId,
        });
        return (update = { ...staged, stagedHandle: "replacement-handle" });
      }),
    );
    const updates: FleetHostUpdater = {
      fleetOperationsSupported: true,
      state: () => Effect.succeed(update),
      stageExact: ({ targetSource }) =>
        Effect.sync(
          () =>
            (update = {
              ...update,
              phase: "staged",
              stagedHandle: "staged-handle",
              provenance: {
                repository: "Jones-Systems/Jones-Code",
                sourceSha: targetSource,
                sourceTree: "c".repeat(40),
                workflow: "main",
                runId: 1,
                runAttempt: 1,
                artifactId: 2,
                artifactDigest: "digest",
                platform: "linux",
                architecture: "x64",
              },
            }),
        ),
      downloadExact: replaceExact,
      guardAutomaticStageRetirementAuthority,
      retireStagedOperation: retireStaged,
      installForOperation: install,
      reconcileOperation: (operationId) =>
        Effect.sync(() => native ?? { state: "absent", operationId }),
      refreshPolicy: Effect.sync(refreshPolicy),
    };
    let nextOperation = 0;
    const create = () =>
      makeFleetUpdates({
        environmentId,
        serviceMode: true,
        store,
        updates,
        quiet: options.readWork === undefined ? quiet : { ...quiet, work: options.readWork },
        ...(options.resolveDispatch === undefined
          ? {}
          : { resolveDispatch: options.resolveDispatch }),
        ...(options.relation === undefined ? {} : { relation: options.relation }),
        ...(options.overnight === undefined ? {} : { overnight: options.overnight }),
        operationId: () => `33333333-3333-4333-8333-${String(++nextOperation).padStart(12, "0")}`,
      });
    return {
      service: yield* create(),
      create,
      refreshPolicy,
      install,
      operations,
      store,
      updates,
      quiet,
      retireStaged,
      guardAutomaticStageRetirementAuthority,
      replaceExact,
      follower: () => follower,
      setFollower: (next: FleetFollowerRecord | null) => {
        follower = next;
      },
      setUpdate: (next: JonesUpdateState) => {
        update = next;
      },
      snapshot: () => update,
      setInstalledSource: (installedSource: JonesUpdateState["installedSource"]) => {
        const { installedSource: _previous, ...rest } = update;
        update = installedSource === undefined ? rest : { ...rest, installedSource };
      },
      setNative: (value: typeof native) => {
        native = value;
      },
    };
  });

describe("fleet host coordination", () => {
  it.effect("applies Off to the updater after the caller disconnects during retirement proof", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "jones-retirement-disconnect-" });
        const f = yield* fixture({ store: createFleetHostStore(home) });
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        f.refreshPolicy.mockClear();
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        f.guardAutomaticStageRetirementAuthority.mockReturnValueOnce(
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({ safe: true }),
          ),
        );
        const off = yield* f.service
          .enroll({
            enrollment: { ...enrollment, enabled: false },
            expectedEnrollmentId: enrollment.enrollmentId,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(started);
        const disconnected = yield* Fiber.interrupt(off).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(disconnected);

        expect((yield* f.service.status()).enrollment?.enabled).toBe(false);
        expect(f.refreshPolicy).toHaveBeenCalledOnce();
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("serializes Off proof and write against reviewed retirement admission", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "jones-retirement-off-" });
        const f = yield* fixture({ store: createFleetHostStore(home) });
        const peer = createFleetHostStore(home);
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        const readback = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        f.guardAutomaticStageRetirementAuthority.mockReturnValueOnce(
          Deferred.succeed(readback, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({ safe: true }),
          ),
        );
        const off = yield* f.service
          .enroll({
            enrollment: { ...enrollment, enabled: false },
            expectedEnrollmentId: enrollment.enrollmentId,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(readback);

        // A reviewed replacement uses this store route before sending to the launcher.
        const retirement = peer.withConfirmedOperationRoute(async (observed) =>
          observed?.enabled === true ? "admitted" : "withdrawn",
        );
        yield* Deferred.succeed(release, undefined);
        expect((yield* Fiber.join(off)).enrollment?.enabled).toBe(false);
        expect(yield* Effect.promise(() => retirement)).toBe("withdrawn");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["switch off", "change consent", "replace enrollment"] as const)(
    "waits for ordered retirement proof before it can %s",
    (change) =>
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        const replacement =
          change === "switch off"
            ? { ...enrollment, enabled: false }
            : change === "change consent"
              ? { ...enrollment, continueRunningThreads: true }
              : { ...enrollment, enrollmentId: "77777777-7777-4777-8777-777777777777" };
        const request = { enrollment: replacement, expectedEnrollmentId: enrollment.enrollmentId };
        const reason = "The launcher has not settled the earlier stage retirement.";
        f.guardAutomaticStageRetirementAuthority.mockReturnValueOnce(
          Effect.succeed({ safe: false, reason }),
        );

        expect(yield* f.service.enroll(request).pipe(Effect.flip)).toMatchObject({
          reason: "conflict",
          message: reason,
        });
        expect((yield* f.service.status()).enrollment).toEqual(enrollment);
        expect(f.guardAutomaticStageRetirementAuthority).toHaveBeenCalledExactlyOnceWith(
          enrollment.enrollmentId,
        );

        expect((yield* f.service.enroll(request)).enrollment).toEqual(replacement);
        expect((yield* f.service.enroll(request)).enrollment).toEqual(replacement);
        expect(f.guardAutomaticStageRetirementAuthority).toHaveBeenCalledTimes(2);
      }),
  );

  it.effect("rejects staging when the installed source SHA changed or is unavailable", () =>
    Effect.gen(function* () {
      for (const sha of ["d".repeat(40), undefined]) {
        const f = yield* fixture();
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        const stage = vi.spyOn(f.updates, "stageExact");
        f.setInstalledSource(
          sha === undefined ? undefined : { ...f.snapshot().installedSource!, sha },
        );
        expect((yield* f.service.stage(input).pipe(Effect.flip)).reason).toBe("binding");
        expect(stage).not.toHaveBeenCalled();
        expect(f.operations.has(input.operationId)).toBe(false);
        expect(f.install).not.toHaveBeenCalled();
      }
    }),
  );

  it.effect("requires explicit enrollment and rejects changed immutable operation bindings", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      expect((yield* f.service.stage(input).pipe(Effect.flip)).message).toContain("not accepted");
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      const staged = yield* f.service.stage(input);
      expect(staged.operation).toMatchObject({ phase: "staged", input });
      expect(staged.update?.installedSource).toEqual(installedSource);
      expect(
        (yield* f.service.stage({ ...input, targetSource: "d".repeat(40) }).pipe(Effect.flip))
          .message,
      ).toContain("another update");
      expect(f.install).not.toHaveBeenCalled();
    }),
  );

  it.effect.each(sourceBindingFailures)(
    "refuses staging when installed source is %s without reserving or staging an operation",
    (failure) =>
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        vi.spyOn(f.updates, "state").mockReturnValue(
          Effect.succeed(failedSourceState(f.snapshot(), failure)),
        );
        const stage = vi.spyOn(f.updates, "stageExact");
        expect((yield* f.service.stage(input).pipe(Effect.flip)).reason).toBe("binding");
        expect(f.operations.size).toBe(0);
        expect(stage).not.toHaveBeenCalled();
        expect(f.install).not.toHaveBeenCalled();
      }),
  );

  it.effect(
    "persists dispatch before IPC and reconciles duplicates across coordinator restart",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        yield* f.service.stage(input);
        const activate = {
          environmentId,
          enrollmentId: enrollment.enrollmentId,
          operationId: input.operationId,
        };
        const result = yield* f.service.activate(activate);
        expect(result.operation?.phase).toBe("pending");
        const restarted = yield* f.create();
        yield* restarted.activate(activate);
        expect(f.install).toHaveBeenCalledTimes(1);
      }),
  );

  it.effect("replays ordered launcher absence but stops on a mismatched native receipt", () =>
    Effect.gen(function* () {
      for (const changed of [false, true]) {
        const resolveDispatch = vi.fn(() => Effect.succeed("rejected" as const));
        const f = yield* fixture({ resolveDispatch });
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        yield* f.service.stage(input);
        f.operations.set(input.operationId, {
          ...f.operations.get(input.operationId)!,
          phase: "dispatching",
        });
        if (changed)
          f.setNative({
            state: "pending",
            operationId: input.operationId,
            binding: {
              environmentId,
              currentVersion: "wrong",
              expectedInstalledSource: input.expectedInstalledSource,
              targetSource: input.targetSource,
              stagedHandle: "staged-handle",
            },
          });
        const result = yield* f.service.activate({
          environmentId,
          enrollmentId: enrollment.enrollmentId,
          operationId: input.operationId,
        });
        expect(resolveDispatch).toHaveBeenCalledWith(input.operationId);
        expect(result.operation?.phase).toBe(changed ? "reconciling" : "pending");
        expect(f.install).toHaveBeenCalledTimes(changed ? 0 : 1);
      }
    }),
  );
});

describe("fleet failure and retirement reconciliation", () => {
  it.effect("fences an unrecorded stage only while its installed source SHA still matches", () =>
    Effect.gen(function* () {
      for (const sha of [input.expectedInstalledSource, "d".repeat(40), undefined]) {
        const f = yield* fixture();
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        yield* f.service.stage(input);
        const { stagedHandle, ...unrecorded } = f.operations.get(input.operationId)!;
        f.operations.set(input.operationId, { ...unrecorded, phase: "staging" });
        f.setInstalledSource(
          sha === undefined ? undefined : { ...f.snapshot().installedSource!, sha },
        );
        const retire = vi.spyOn(f.updates, "retireStagedOperation");
        if (sha === input.expectedInstalledSource) {
          expect((yield* f.service.retire(input)).operation?.phase).toBe("superseded");
          expect(retire).not.toHaveBeenCalled();
          expect(f.snapshot().stagedHandle).toBe(stagedHandle);
        } else {
          expect((yield* f.service.retire(input).pipe(Effect.flip)).reason).toBe("binding");
          expect(retire).not.toHaveBeenCalled();
          expect(f.operations.get(input.operationId)?.phase).toBe("staging");
        }
        expect(f.install).not.toHaveBeenCalled();
      }
    }),
  );

  it.effect("does not retry a refused install after installed source identity is lost", () =>
    Effect.gen(function* () {
      for (const sha of ["d".repeat(40), undefined]) {
        const f = yield* fixture();
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        yield* f.service.stage(input);
        f.install.mockImplementation((request) =>
          Effect.sync(() => {
            request.onBeforeDispatchRefusal?.({ ...request, kind: "before-dispatch" });
            f.setInstalledSource(
              sha === undefined ? undefined : { ...f.snapshot().installedSource!, sha },
            );
            return {
              ...f.snapshot(),
              phase: "error",
              message: "Installed source changed during preparation.",
            };
          }),
        );
        expect((yield* f.service.activate(input)).operation).toMatchObject({
          phase: "blocked",
          reason: "Installed source changed during preparation.",
        });
        expect((yield* f.service.activate(input)).operation?.phase).toBe("blocked");
        expect(f.install).toHaveBeenCalledTimes(1);
      }
    }),
  );

  it.effect(
    "observes a reservation gap through pending to committed without repeating installation",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        yield* f.service.stage(input);
        const selected = f.operations.get(input.operationId)!;
        f.operations.set(input.operationId, { ...selected, phase: "dispatching" });
        const binding = {
          environmentId,
          currentVersion: selected.currentVersion,
          expectedInstalledSource: input.expectedInstalledSource,
          targetSource: input.targetSource,
          stagedHandle: selected.stagedHandle!,
        };
        f.setNative({
          state: "blocked",
          operationId: input.operationId,
          binding,
          reason: "reservation precedes native state",
        });
        expect((yield* f.service.status(input.operationId)).operation?.phase).toBe("reconciling");
        f.setNative({ state: "absent", operationId: input.operationId });
        expect((yield* f.service.activate(input)).operation?.phase).toBe("reconciling");
        f.setNative({
          state: "pending",
          operationId: input.operationId,
          binding,
          updateId: input.operationId,
        });
        expect((yield* f.service.status(input.operationId)).operation?.phase).toBe("pending");
        f.setNative({
          state: "committed",
          operationId: input.operationId,
          binding,
          updateId: input.operationId,
        });
        expect((yield* f.service.status(input.operationId)).operation?.phase).toBe("committed");
        expect(f.install).not.toHaveBeenCalled();
      }),
  );

  it.effect("ends a reconciling operation the launcher proved rejected without reinstalling", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      yield* f.service.stage(input);
      const selected = f.operations.get(input.operationId)!;
      f.operations.set(input.operationId, { ...selected, phase: "dispatching" });
      const binding = {
        environmentId,
        currentVersion: selected.currentVersion,
        expectedInstalledSource: input.expectedInstalledSource,
        targetSource: input.targetSource,
        stagedHandle: selected.stagedHandle!,
      };
      f.setNative({
        state: "blocked",
        operationId: input.operationId,
        binding,
        reason: "reservation precedes native state",
      });
      expect((yield* f.service.status(input.operationId)).operation?.phase).toBe("reconciling");
      // A rejection bound to another installation proves nothing about this one.
      f.setNative({
        state: "rejected",
        operationId: input.operationId,
        binding: { ...binding, targetSource: "0".repeat(40) },
      });
      expect((yield* f.service.status(input.operationId)).operation?.phase).toBe("reconciling");
      f.setNative({
        state: "rejected",
        operationId: input.operationId,
        binding,
        reason: "The launcher finished this request without accepting it.",
      });
      const ended = (yield* f.service.status(input.operationId)).operation;
      expect(ended?.phase).toBe("blocked");
      expect(ended?.reason).toBe("The launcher finished this request without accepting it.");
      expect((yield* f.service.activate(input)).operation?.phase).toBe("blocked");
      expect(f.install).not.toHaveBeenCalled();
    }),
  );

  it.effect("retains a preacceptance refusal reason and safely retries only native absence", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      yield* f.service.stage(input);
      f.install.mockImplementation((request) =>
        Effect.sync(() => {
          request.onBeforeDispatchRefusal?.({ ...request, kind: "before-dispatch" });
          return {
            ...f.snapshot(),
            phase: "error",
            message: "Insufficient capacity for the retained backup.",
          };
        }),
      );
      const first = yield* f.service.activate(input);
      expect(first.operation).toMatchObject({
        phase: "install-blocked",
        reason: "Insufficient capacity for the retained backup.",
      });
      expect((yield* f.service.status(input.operationId)).operation?.reason).toContain("capacity");
      // The retry is another automatic activation, so it waits out the spacing first.
      const early = yield* f.service.activate(input);
      expect(early.operation).toMatchObject({
        phase: "install-blocked",
        reason: "The previous automatic update was too recent.",
      });
      expect(f.install).toHaveBeenCalledTimes(1);
      yield* TestClock.adjust(AUTOMATIC_ACTIVATION_SPACING_MS);
      yield* f.service.activate(input);
      expect(f.install).toHaveBeenCalledTimes(2);
    }),
  );

  it.effect(
    "holds an ambiguous handoff until the launcher proves the original request absent",
    () =>
      Effect.gen(function* () {
        const resolveDispatch = vi.fn(() => Effect.succeed("unknown" as "unknown" | "rejected"));
        const f = yield* fixture({ resolveDispatch });
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        yield* f.service.stage(input);
        f.install.mockReturnValueOnce(
          Effect.succeed({ ...f.snapshot(), phase: "error", message: "Launcher reply timed out." }),
        );
        expect((yield* f.service.activate(input)).operation).toMatchObject({
          phase: "reconciling",
          reason: "Launcher reply timed out.",
        });
        yield* TestClock.adjust(AUTOMATIC_ACTIVATION_SPACING_MS);
        expect((yield* f.service.activate(input)).operation?.phase).toBe("reconciling");
        expect(f.install).toHaveBeenCalledTimes(1);
        resolveDispatch.mockReturnValue(Effect.succeed("rejected"));
        expect((yield* f.service.activate(input)).operation?.phase).toBe("pending");
        expect(f.install.mock.calls.map(([request]) => request.operationId)).toEqual([
          input.operationId,
          input.operationId,
        ]);
      }),
  );

  it.effect.each([
    ["correlated legacy refusal", "readable absence"],
    ["correlated legacy refusal", "unreadable receipt"],
    ["bound pre-dispatch refusal", "readable absence"],
    ["bound pre-dispatch refusal", "unreadable receipt"],
  ] as const)("reconciles a %s with %s without repeating the handoff early", ([proof, readback]) =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      yield* f.service.stage(input);
      const reason = "The launcher declined the exact request before acceptance.";
      f.install.mockImplementationOnce((request) =>
        Effect.sync(() => {
          if (proof === "correlated legacy refusal")
            request.onLauncherRejection?.({ ...request, kind: "launcher-rejected", reason });
          else request.onBeforeDispatchRefusal?.({ ...request, kind: "before-dispatch" });
          if (readback === "unreadable receipt")
            f.setNative({
              state: "blocked",
              operationId: input.operationId,
              reason: "Unreadable",
            });
          f.setUpdate({ ...f.snapshot(), phase: "blocked", message: reason });
          return f.snapshot();
        }),
      );
      const first = (yield* f.service.activate(input)).operation;
      expect(first).toMatchObject(
        readback === "readable absence"
          ? { phase: "install-blocked", dispatchNotAccepted: true, reason }
          : { phase: "reconciling", reason: "Unreadable" },
      );
      expect(f.install).toHaveBeenCalledTimes(1);
      yield* TestClock.adjust(AUTOMATIC_ACTIVATION_SPACING_MS);
      if (readback === "unreadable receipt") {
        expect((yield* f.service.activate(input)).operation?.phase).toBe("reconciling");
        expect(f.install).toHaveBeenCalledTimes(1);
        f.setNative({ state: "absent", operationId: input.operationId });
        // Settle without immediately sending, then restart and verify the settled proof.
        f.quiet.set({ runningTerminals: 1 });
        expect((yield* f.service.activate(input)).operation).toMatchObject({
          phase: "install-blocked",
          dispatchNotAccepted: true,
        });
        f.quiet.set({ runningTerminals: 0 });
        const restarted = yield* f.create();
        expect((yield* restarted.activate(input)).operation?.phase).toBe("pending");
      } else {
        f.setNative({ state: "blocked", operationId: input.operationId });
        expect((yield* f.service.status(input.operationId)).operation?.phase).toBe("reconciling");
        f.setNative({ state: "absent", operationId: input.operationId });
        const restarted = yield* f.create();
        expect((yield* restarted.activate(input)).operation?.phase).toBe("pending");
      }
      expect(f.install.mock.calls.map(([request]) => request.operationId)).toEqual([
        input.operationId,
        input.operationId,
      ]);
    }),
  );

  it.effect.each(["accepted", "different binding", "unrelated reply"] as const)(
    "does not retry an explicit-reply dispatch with %s evidence",
    (evidence) =>
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        yield* f.service.stage(input);
        f.install.mockImplementationOnce((request) =>
          Effect.sync(() => {
            request.onLauncherRejection?.({
              ...request,
              kind: "launcher-rejected",
              operationId: evidence === "unrelated reply" ? "other-operation" : input.operationId,
              reason: "The launcher returned a refusal.",
            });
            if (evidence === "accepted") {
              f.setNative({
                state: "pending",
                operationId: request.operationId,
                binding: request,
                updateId: request.operationId,
              });
            } else if (evidence === "different binding") {
              f.setNative({
                state: "rejected",
                operationId: request.operationId,
                binding: { ...request, stagedHandle: "other-stage" },
              });
            }
            return { ...f.snapshot(), phase: "blocked" };
          }),
        );
        const phase = evidence === "accepted" ? "pending" : "reconciling";
        const first = (yield* f.service.activate(input)).operation;
        expect(first?.phase).toBe(phase);
        expect(first?.dispatchNotAccepted).toBeUndefined();
        yield* TestClock.adjust(AUTOMATIC_ACTIVATION_SPACING_MS);
        expect((yield* f.service.activate(input)).operation?.phase).toBe(phase);
        expect(f.install).toHaveBeenCalledTimes(1);
      }),
  );

  it.effect("preserves a settled refusal during an older unreadable status read", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      yield* f.service.stage(input);
      f.install.mockImplementationOnce((request) =>
        Effect.sync(() => {
          request.onBeforeDispatchRefusal?.({ ...request, kind: "before-dispatch" });
          f.setNative({ state: "blocked", operationId: input.operationId });
          return { ...f.snapshot(), phase: "blocked", message: "Before launcher dispatch." };
        }),
      );
      expect((yield* f.service.activate(input)).operation?.phase).toBe("reconciling");

      const readStarted = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      vi.spyOn(f.updates, "reconcileOperation").mockImplementationOnce((operationId) =>
        Deferred.succeed(readStarted, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as({
            state: "blocked",
            operationId,
            reason: "Older unreadable receipt.",
          } as const),
        ),
      );
      const stale = yield* f.service.status(input.operationId).pipe(Effect.forkScoped);
      yield* Deferred.await(readStarted);
      f.setNative({ state: "absent", operationId: input.operationId });
      f.quiet.set({ runningTerminals: 1 });
      const retained = { phase: "install-blocked", dispatchNotAccepted: true };
      expect((yield* f.service.activate(input)).operation).toMatchObject(retained);

      yield* Deferred.succeed(release, undefined);
      expect((yield* Fiber.join(stale)).operation).toMatchObject(retained);
      const restarted = yield* f.create();
      expect((yield* restarted.status(input.operationId)).operation).toMatchObject(retained);
      expect(f.install).toHaveBeenCalledTimes(1);
      yield* TestClock.adjust(AUTOMATIC_ACTIVATION_SPACING_MS);
      f.quiet.set({ runningTerminals: 0 });
      expect((yield* restarted.activate(input)).operation?.phase).toBe("pending");
      expect(f.install.mock.calls.map(([request]) => request.operationId)).toEqual([
        input.operationId,
        input.operationId,
      ]);
    }),
  );

  it.effect.each(sourceBindingFailures)(
    "makes preacceptance refusal terminal when installed source becomes %s",
    (failure) =>
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        yield* f.service.stage(input);
        f.install.mockImplementation((request) =>
          Effect.sync(() => {
            request.onBeforeDispatchRefusal?.({ ...request, kind: "before-dispatch" });
            vi.spyOn(f.updates, "state").mockReturnValue(
              Effect.succeed(failedSourceState(f.snapshot(), failure)),
            );
            return { ...f.snapshot(), phase: "error", message: "Preparation refused." };
          }),
        );
        const result = yield* f.service.activate(input);
        expect(result.operation).toMatchObject({
          phase: "blocked",
          reason: "Preparation refused.",
        });
        expect((yield* f.service.activate(input)).operation?.phase).toBe("blocked");
        expect(f.install).toHaveBeenCalledTimes(1);
      }),
  );

  it.effect.each(["staging-receipt", "missing-receipt"] as const)(
    "fences a legacy request without revoking another attempt's matching stage with %s",
    (receipt) =>
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        if (receipt === "staging-receipt")
          f.operations.set(input.operationId, {
            input,
            currentVersion: f.snapshot().currentVersion!,
            continueRunningThreads: enrollment.continueRunningThreads,
            phase: "staging",
          });
        yield* f.updates.stageExact({
          targetSource: input.targetSource,
          operationId: input.operationId,
        });
        const retire = vi.spyOn(f.updates, "retireStagedOperation");
        const restarted = yield* f.create();
        expect((yield* restarted.retire(input)).operation?.phase).toBe("superseded");
        expect(retire).not.toHaveBeenCalled();
        expect(f.snapshot().stagedHandle).toBe("staged-handle");
        expect((yield* restarted.stage(input)).operation?.phase).toBe("superseded");
        expect(f.install).not.toHaveBeenCalled();
      }),
  );

  it.effect.each(sourceBindingFailures)(
    "preserves the recovered native slot when installed source is %s",
    (failure) =>
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        yield* f.updates.stageExact({
          targetSource: input.targetSource,
          operationId: input.operationId,
        });
        vi.spyOn(f.updates, "state").mockReturnValue(
          Effect.succeed(failedSourceState(f.snapshot(), failure)),
        );
        const retire = vi.spyOn(f.updates, "retireStagedOperation");
        const restarted = yield* f.create();
        expect((yield* restarted.retire(input).pipe(Effect.flip)).reason).toBe(
          failure === "unavailable" ? "bootstrap-required" : "binding",
        );
        expect(f.operations.size).toBe(0);
        expect(retire).not.toHaveBeenCalled();
        expect(f.install).not.toHaveBeenCalled();
      }),
  );

  it.effect("retires only an unaccepted operation and tombstones a delayed old stage request", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      yield* f.service.stage(input);
      expect((yield* f.service.retire(input)).operation?.phase).toBe("superseded");
      expect((yield* f.service.stage(input)).operation?.phase).toBe("superseded");
      const next = {
        ...input,
        operationId: "33333333-3333-4333-8333-333333333333",
        targetSource: "c".repeat(40),
      };
      expect((yield* f.service.stage(next)).operation?.phase).toBe("staged");
      expect(f.install).not.toHaveBeenCalled();
    }),
  );
});

it.effect(
  "keeps status readable without interpreting its own reservation-before-state interval",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      yield* f.service.stage(input);
      const started = yield* Deferred.make<void>();
      const waiting = yield* Deferred.make<void>();
      const selected = f.operations.get(input.operationId)!;
      const binding = {
        environmentId,
        currentVersion: selected.currentVersion,
        expectedInstalledSource: input.expectedInstalledSource,
        targetSource: input.targetSource,
        stagedHandle: selected.stagedHandle!,
      };
      f.install.mockImplementation(() =>
        Effect.gen(function* () {
          f.setNative({
            state: "blocked",
            operationId: input.operationId,
            binding,
            reason: "reservation before pending state",
          });
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(waiting);
          f.setNative({
            state: "pending",
            operationId: input.operationId,
            binding,
            updateId: input.operationId,
          });
          return { ...f.snapshot(), phase: "installing" as const };
        }),
      );
      const installing = yield* f.service.activate(input).pipe(Effect.forkScoped);
      yield* Effect.gen(function* () {
        yield* Deferred.await(started);
        expect((yield* f.service.status(input.operationId)).operation?.phase).toBe("dispatching");
      }).pipe(Effect.ensuring(Deferred.succeed(waiting, undefined)));
      expect((yield* Fiber.join(installing)).operation?.phase).toBe("pending");
    }).pipe(Effect.scoped),
);

const isoAt = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));
const idleWork: HostWorkSnapshot = {
  activeRuns: 0,
  unheldQueuedRuns: 0,
  processEffects: 0,
  backgroundTasks: 0,
  pendingRequests: [],
};

describe("automatic activation quiet window", () => {
  it.effect(
    "holds a laptop campaign until input is idle and nothing a restart cuts is running",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        yield* f.service.stage(input);
        f.quiet.set({ lastInputAt: 0 });
        expect((yield* f.service.activate(input)).operation).toMatchObject({
          phase: "install-blocked",
          reason: expect.stringContaining("10 minutes left"),
        });
        yield* TestClock.adjust(QUIET_INPUT_IDLE_MS);
        f.quiet.set({ runningTerminals: 1 });
        expect((yield* f.service.activate(input)).operation?.reason).toBe(
          "Waiting for terminal commands (1) to finish.",
        );
        f.quiet.set({ runningTerminals: 0 });
        f.quiet.setWork({
          ...idleWork,
          activeRuns: 2,
          pendingRequests: [
            { kind: "user_input", capability: "message" },
            { kind: "command_execution_approval", capability: "live" },
          ],
        });
        expect((yield* f.service.activate(input)).operation?.reason).toBe(
          "Waiting for running turns or delegated tasks (2), approvals waiting in a live provider session (1) to finish.",
        );
        expect(f.install).not.toHaveBeenCalled();
        expect(f.follower()?.lastAutomaticActivationAt ?? null).toBeNull();
        // A question answerable by message survives the restart, so it does not hold the update.
        f.quiet.setWork({
          ...idleWork,
          pendingRequests: [{ kind: "user_input", capability: "message" }],
        });
        expect((yield* f.service.activate(input)).operation?.phase).toBe("pending");
        expect(f.install).toHaveBeenCalledTimes(1);
        expect(f.follower()?.lastAutomaticActivationAt).toBe(isoAt(QUIET_INPUT_IDLE_MS));
      }),
  );

  const window = { startsAt: 0, endsAt: 1 };
  const overnight = (
    kind: "off" | "closed" | "open",
    decision: OvernightDecision,
    skips: string[] = [],
  ): Parameters<typeof makeFleetUpdates>[0]["overnight"] => ({
    state: Effect.succeed(kind === "off" ? { kind } : { kind, window }),
    decide: Effect.succeed(decision),
    noteSkip: ({ code }) =>
      Effect.sync(() => {
        skips.push(code);
      }),
  });
  const runningTurn = { ...idleWork, activeRuns: 1 };

  it.effect.each(["off", "closed"] as const)(
    "holds for any running work while this host's overnight setting or window is %s",
    (kind) =>
      Effect.gen(function* () {
        const f = yield* fixture({ overnight: overnight(kind, { ready: true, agents: 1 }) });
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        yield* f.service.stage(input);
        f.quiet.setWork(runningTurn);
        expect((yield* f.service.activate(input)).operation?.reason).toBe(
          "Waiting for running turns or delegated tasks (1) to finish.",
        );
        expect(f.install).not.toHaveBeenCalled();
      }),
  );

  it.effect("installs beside running agents once this host's own overnight rules allow it", () =>
    Effect.gen(function* () {
      const f = yield* fixture({ overnight: overnight("open", { ready: true, agents: 1 }) });
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      yield* f.service.stage(input);
      f.quiet.setWork(runningTurn);
      expect((yield* f.service.activate(input)).operation?.phase).toBe("pending");
      expect(f.install).toHaveBeenCalledOnce();
    }),
  );

  it.effect("explains and records the overnight rule that holds this host", () =>
    Effect.gen(function* () {
      const skips: string[] = [];
      const reason = "4 agents were running or queued. The limit is 3.";
      const f = yield* fixture({
        overnight: overnight(
          "open",
          { ready: false, agents: 4, code: "too-many-agents", reason },
          skips,
        ),
      });
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      yield* f.service.stage(input);
      f.quiet.setWork({ ...idleWork, activeRuns: 4 });
      expect((yield* f.service.activate(input)).operation?.reason).toBe(reason);
      expect(skips).toContain("too-many-agents");
      expect(f.install).not.toHaveBeenCalled();
    }),
  );

  it.effect("rechecks admission just before the handoff and keeps a withdrawn stage ready", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      yield* f.service.stage(input);
      const admissions: Array<string | undefined> = [];
      f.install.mockImplementation((request) =>
        Effect.gen(function* () {
          admissions.push(yield* Effect.promise(() => request.admit!()));
          f.quiet.set({ lastInputAt: yield* Clock.currentTimeMillis });
          const reason = yield* Effect.promise(() => request.admit!());
          admissions.push(reason);
          request.onBeforeDispatchRefusal?.({ ...request, kind: "before-dispatch" });
          return {
            ...f.snapshot(),
            phase: "staged" as const,
            message: `The automatic update was withdrawn before the launcher accepted it: ${reason}`,
          };
        }),
      );
      const withdrawn = yield* f.service.activate(input);
      expect(admissions[0]).toBeUndefined();
      expect(admissions[1]).toContain("10 minutes");
      expect(withdrawn.operation).toMatchObject({
        phase: "install-blocked",
        reason: expect.stringContaining("withdrawn"),
      });
    }),
  );
});

describe("following host", () => {
  const leaderInput = {
    enrollmentId: enrollment.enrollmentId,
    environmentId,
    repository: "Jones-Systems/Jones-Code" as const,
    committedSource: input.targetSource,
    committedTree: "c".repeat(40),
  };
  const pendingInstall = (f: Effect.Success<ReturnType<typeof fixture>>) =>
    f.install.mockImplementation((request) =>
      Effect.sync(() => {
        f.setNative({ state: "pending", operationId: request.operationId, binding: request });
        return { ...f.snapshot(), phase: "installing" as const };
      }),
    );

  it.effect("refreshes a retained follower policy when the durable enrollment is Off", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      f.setUpdate({ ...f.snapshot(), policy: { role: "follower", leaderSource: null } });
      f.refreshPolicy.mockClear();
      yield* Effect.promise(() =>
        f.store.editEnrollment(() => ({ ...enrollment, enabled: false })),
      );
      yield* f.service.follow;
      expect(f.refreshPolicy).toHaveBeenCalledOnce();
      expect(f.install).not.toHaveBeenCalled();
    }),
  );

  it.effect("keeps an interrupted campaign owned until its outstanding preparation exits", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      yield* f.service.leader(leaderInput);
      yield* f.service.stage(input);
      const preparing = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const finished: string[] = [];
      f.install.mockImplementation((request) =>
        Deferred.succeed(preparing, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(
            guardFollowerLauncher(
              Effect.sync(() => {
                finished.push("launcher");
                f.setNative({
                  state: "pending",
                  operationId: request.operationId,
                  binding: request,
                });
                return { ...f.snapshot(), phase: "installing" as const };
              }),
            ).pipe(
              Effect.provideService(FollowerLauncherAdmission, request.followerAdmission),
              Effect.orDie,
            ),
          ),
        ),
      );
      const activate = yield* f.service.activate(input).pipe(Effect.forkScoped);
      yield* Deferred.await(preparing);
      const disconnected = yield* Fiber.interrupt(activate).pipe(Effect.forkScoped);
      const off = yield* f.service
        .enroll({
          enrollment: { ...enrollment, enabled: false },
          expectedEnrollmentId: enrollment.enrollmentId,
        })
        .pipe(
          Effect.tap(() => Effect.sync(() => finished.push("off"))),
          Effect.forkScoped,
        );
      yield* Effect.yieldNow;
      expect(finished).toEqual([]);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(disconnected);
      expect((yield* Fiber.join(off)).enrollment?.enabled).toBe(false);
      expect(finished).toEqual(["launcher", "off"]);
      expect((yield* f.service.status(input.operationId)).operation?.phase).toBe("pending");
    }),
  );

  it.effect("rechecks committed enrollment after campaign preparation and before native send", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      yield* f.service.leader(leaderInput);
      yield* f.service.stage(input);
      const send = vi.fn();
      f.install.mockImplementation((request) =>
        Effect.gen(function* () {
          // Commit shutoff at the durable store boundary before native admission runs.
          yield* Effect.promise(() =>
            f.store.editEnrollment(() => ({ ...enrollment, enabled: false })),
          );
          const result = yield* guardFollowerLauncher(Effect.sync(send)).pipe(
            Effect.provideService(FollowerLauncherAdmission, request.followerAdmission),
            Effect.result,
          );
          expect(result._tag).toBe("Failure");
          request.onBeforeDispatchRefusal?.({ ...request, kind: "before-dispatch" });
          return {
            ...f.snapshot(),
            phase: "staged" as const,
            message: result._tag === "Failure" ? result.failure.message : "missed shutoff",
          };
        }),
      );
      expect((yield* f.service.activate(input)).operation).toMatchObject({
        phase: "install-blocked",
        reason: "Fleet enrollment changed before automatic installation.",
      });
      expect(send).not.toHaveBeenCalled();
    }),
  );

  it.effect("rejects delayed reports bound to a superseded receipt in the same enrollment", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      yield* f.service.leader(leaderInput);
      const old = (yield* f.service.status()).follower?.leaderReport;
      expect(old?.ordered).toBe(false);
      const accepted = yield* f.service.leader({
        ...leaderInput,
        expectedLeaderRevision: old!.revision,
      });
      const revision = accepted.follower!.leaderReport!.revision;
      expect(accepted.follower?.leaderReport).toMatchObject({ ordered: true });
      expect(accepted.follower?.leaderPublishedAt).toBe(isoAt(0));
      const later = {
        ...leaderInput,
        committedSource: "d".repeat(40),
        committedTree: "e".repeat(40),
        expectedLeaderRevision: revision,
      };
      const current = yield* f.service.leader(later);
      expect(current.follower?.leaderSource).toBe(later.committedSource);
      expect((yield* f.service.leader(later)).follower?.leaderReport).toEqual(
        current.follower?.leaderReport,
      );
      const restarted = yield* f.create();
      for (const stale of [leaderInput, { ...leaderInput, expectedLeaderRevision: revision }]) {
        expect((yield* restarted.leader(stale).pipe(Effect.flip)).reason).toBe("conflict");
      }
      expect((yield* restarted.status()).follower).toMatchObject({
        leaderSource: later.committedSource,
        leaderReport: current.follower?.leaderReport,
      });
    }),
  );

  it.effect("waits for the laptop, prepares its build at once and activates it when quiet", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      pendingInstall(f);
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      expect((yield* f.service.status()).follower).toMatchObject({
        protocol: 1,
        leaderSource: null,
        state: "waiting-for-leader",
      });
      yield* f.service.follow;
      expect(f.snapshot().stagedHandle).toBeUndefined();
      f.quiet.set({ lastInputAt: 0 });
      const acknowledged = yield* f.service.leader(leaderInput);
      expect(acknowledged.follower).toMatchObject({
        leaderSource: input.targetSource,
        leaderPublishedAt: isoAt(0),
      });
      expect((yield* f.service.status()).follower?.leaderPublishedAt).toBe(isoAt(0));
      yield* f.service.leader(leaderInput);
      expect(f.follower()?.leader).toEqual({
        enrollmentId: enrollment.enrollmentId,
        committedSource: input.targetSource,
        committedTree: leaderInput.committedTree,
        publishedAt: isoAt(0),
      });
      yield* f.service.follow;
      expect(f.snapshot().provenance?.sourceSha).toBe(input.targetSource);
      expect((yield* f.service.status()).follower).toMatchObject({
        state: "waiting-for-quiet",
        leaderSource: input.targetSource,
        notBefore: isoAt(QUIET_INPUT_IDLE_MS),
        quiet: { requiredInputIdleMs: QUIET_INPUT_IDLE_MS, blockers: [] },
      });
      expect(f.install).not.toHaveBeenCalled();
      yield* TestClock.adjust(QUIET_INPUT_IDLE_MS);
      yield* f.service.follow;
      expect(f.install).toHaveBeenCalledTimes(1);
      expect(f.install.mock.calls[0]![0]).toMatchObject({
        targetSource: input.targetSource,
        expectedInstalledSource: input.expectedInstalledSource,
        stagedHandle: "staged-handle",
      });
      expect((yield* f.service.status()).follower?.state).toBe("activating");
      yield* f.service.follow;
      expect(f.install).toHaveBeenCalledTimes(1);

      const accepted = f.install.mock.calls[0]![0];
      f.setNative({ state: "committed", operationId: accepted.operationId, binding: accepted });
      f.setUpdate({
        ...f.snapshot(),
        phase: "no-new",
        currentVersion: "linux-package-version",
        installedSource: {
          repository: "Jones-Systems/Jones-Code",
          sha: leaderInput.committedSource,
          tree: leaderInput.committedTree,
        },
      });
      const restarted = yield* f.create();
      yield* restarted.follow;
      expect(yield* restarted.status(accepted.operationId)).toMatchObject({
        follower: { state: "current", leaderSource: leaderInput.committedSource },
        operation: { phase: "committed", input: { operationId: accepted.operationId } },
      });
      expect(f.install).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("observes a terminal starting while the durable quiet-work read is in flight", () =>
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const readWork = Deferred.succeed(reading, undefined).pipe(
        Effect.andThen(Deferred.await(resume)),
        Effect.as(idleWork),
      );
      const f = yield* fixture({ readWork });
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      yield* f.service.leader(leaderInput);
      const following = yield* f.service.follow.pipe(Effect.forkScoped);
      yield* Deferred.await(reading);
      f.quiet.set({ runningTerminals: 1 });
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(following);
      expect(f.install).not.toHaveBeenCalled();
      expect((yield* f.service.status()).follower).toMatchObject({
        state: "waiting-for-quiet",
        quiet: { blockers: [{ kind: "terminal", count: 1 }] },
      });
    }),
  );

  it.effect(
    "withdraws an old staged build when a new report arrives during activation preparation",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        yield* f.service.leader(leaderInput);
        const replacement = {
          ...leaderInput,
          committedSource: "c".repeat(40),
          committedTree: "d".repeat(40),
        };
        let withdrawn: string | undefined;
        f.install.mockImplementation((request) =>
          Effect.gen(function* () {
            yield* f.service.leader(replacement).pipe(Effect.orDie);
            const send = vi.fn();
            const result = yield* guardFollowerLauncher(Effect.sync(send)).pipe(
              Effect.provideService(FollowerLauncherAdmission, request.followerAdmission),
              Effect.result,
            );
            if (result._tag === "Failure") withdrawn = result.failure.message;
            request.onBeforeDispatchRefusal?.({ ...request, kind: "before-dispatch" });
            expect(send).not.toHaveBeenCalled();
            return { ...f.snapshot(), phase: "staged" as const };
          }),
        );

        yield* f.service.follow;
        expect(withdrawn).toContain("The laptop reported a different build");
        expect(f.snapshot().stagedHandle).toBe("staged-handle");
        expect((yield* f.service.status()).follower).toMatchObject({
          leaderSource: replacement.committedSource,
          state: "preparing",
        });
      }),
  );

  it.effect("serializes a newer leader acknowledgement after the current native launch", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      yield* f.service.leader(leaderInput);
      const sending = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      f.install.mockImplementation((request) =>
        guardFollowerLauncher(
          Effect.gen(function* () {
            yield* Deferred.succeed(sending, undefined);
            yield* Deferred.await(release);
            f.setNative({ state: "pending", operationId: request.operationId, binding: request });
            return { ...f.snapshot(), phase: "installing" as const };
          }),
        ).pipe(
          Effect.provideService(FollowerLauncherAdmission, request.followerAdmission),
          Effect.orDie,
        ),
      );
      const follow = yield* f.service.follow.pipe(Effect.forkScoped);
      yield* Deferred.await(sending);
      const later = {
        ...leaderInput,
        committedSource: "c".repeat(40),
        committedTree: "d".repeat(40),
      };
      const writing = yield* Deferred.make<void>();
      const report = yield* Effect.gen(function* () {
        yield* Deferred.succeed(writing, undefined);
        return yield* f.service.leader(later);
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(writing);
      expect(f.follower()?.leader?.committedSource).toBe(leaderInput.committedSource);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(follow);
      expect((yield* Fiber.join(report)).follower?.leaderSource).toBe(later.committedSource);
    }),
  );

  it.effect(
    "resumes a dispatch after receipt access recovers and the launcher proves absence",
    () =>
      Effect.gen(function* () {
        const resolveDispatch = vi.fn<(id: string) => Effect.Effect<"rejected" | "unknown">>();
        resolveDispatch.mockReturnValue(Effect.succeed("unknown"));
        const f = yield* fixture({ resolveDispatch });
        pendingInstall(f);
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        yield* f.service.leader(leaderInput);
        const staged = yield* f.service.stage(input);
        f.operations.set(input.operationId, { ...staged.operation!, phase: "dispatching" });
        f.setFollower({
          ...f.follower()!,
          operation: {
            operationId: input.operationId,
            targetSource: input.targetSource,
            expectedInstalledSource: input.expectedInstalledSource,
          },
        });

        f.setNative({
          state: "blocked",
          operationId: input.operationId,
          reason: "The native receipt is temporarily unreadable.",
        });
        const restarted = yield* f.create();
        yield* restarted.follow;
        expect((yield* restarted.status()).follower).toMatchObject({
          state: "reconciling",
          operationId: input.operationId,
        });
        expect(f.install).not.toHaveBeenCalled();

        f.setNative({ state: "absent", operationId: input.operationId });
        resolveDispatch.mockReturnValue(Effect.succeed("rejected"));
        yield* restarted.follow;
        expect(f.install).toHaveBeenCalledTimes(1);
        expect(f.install.mock.calls[0]![0].operationId).toBe(input.operationId);
        expect((yield* restarted.status(input.operationId)).operation?.phase).toBe("pending");
        yield* restarted.follow;
        expect(resolveDispatch).toHaveBeenCalledTimes(2);
        expect(f.install).toHaveBeenCalledTimes(1);
      }),
  );

  it.effect("keeps a rejected predecessor until its exact stage can be verified and adopted", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      yield* f.service.leader(leaderInput);
      f.install.mockImplementationOnce((request) =>
        Effect.sync(() => {
          f.setNative({
            state: "rejected",
            operationId: request.operationId,
            binding: request,
            reason: "The launcher retired the rejected reservation.",
          });
          f.setUpdate({ ...f.snapshot(), phase: "blocked" });
          return f.snapshot();
        }),
      );
      yield* f.service.follow;
      const predecessor = f.follower()!.operation!.operationId;
      const original = f.operations.get(predecessor)!;
      expect(original.phase).toBe("blocked");

      const adopt = vi
        .spyOn(f.updates, "stageExact")
        .mockReturnValueOnce(
          Effect.succeed({ ...f.snapshot(), message: "The retained stage could not be read." }),
        )
        .mockImplementation(() =>
          Effect.sync(() => {
            f.setUpdate({ ...f.snapshot(), phase: "staged" });
            return f.snapshot();
          }),
        );
      yield* f.service.follow;
      expect(f.follower()?.operation?.operationId).toBe(predecessor);
      expect(f.operations.size).toBe(1);
      expect((yield* f.service.status()).follower?.reason).toBe(
        "The retained stage could not be read.",
      );

      yield* TestClock.adjust(FOLLOWER_STAGE_RETRY_MS);
      f.quiet.set({ runningTerminals: 1 });
      yield* f.service.follow;
      const successor = f.follower()!.operation!.operationId;
      expect(successor).not.toBe(predecessor);
      expect(adopt).toHaveBeenLastCalledWith({
        operationId: successor,
        targetSource: input.targetSource,
        adoptRejectedStage: {
          operationId: predecessor,
          environmentId,
          currentVersion: original.currentVersion,
          expectedInstalledSource: input.expectedInstalledSource,
          targetSource: input.targetSource,
          stagedHandle: original.stagedHandle,
          sourceTree: leaderInput.committedTree,
        },
      });
      expect(f.operations.get(successor)).toMatchObject({
        phase: "staged",
        stagedHandle: original.stagedHandle,
        continueRunningThreads: enrollment.continueRunningThreads,
      });
      expect(f.operations.get(predecessor)).toEqual(original);

      const verifiedStage = f.snapshot();
      f.setUpdate({
        ...verifiedStage,
        provenance: { ...verifiedStage.provenance!, sourceTree: "0".repeat(40) },
      });
      f.quiet.set({ runningTerminals: 0 });
      yield* f.service.follow;
      expect(f.install).toHaveBeenCalledTimes(1);
      expect((yield* f.service.status()).follower?.state).toBe("prepare-blocked");
      f.setUpdate(verifiedStage);
      yield* f.service.follow;
      expect(f.install.mock.calls.map(([request]) => request.operationId)).toEqual([
        predecessor,
        successor,
      ]);
      expect(f.retireStaged).not.toHaveBeenCalled();
    }),
  );

  it.effect.each(["unreadable", "another binding", "accepted", "changed consent"] as const)(
    "preserves a blocked stage without authorized durable rejection for %s",
    (evidence) =>
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        yield* f.service.leader(leaderInput);
        yield* f.service.stage(input);
        const original = f.operations.get(input.operationId)!;
        f.operations.set(input.operationId, { ...original, phase: "blocked" });
        f.setFollower({
          ...f.follower()!,
          operation: {
            operationId: input.operationId,
            targetSource: input.targetSource,
            expectedInstalledSource: input.expectedInstalledSource,
          },
        });
        f.setUpdate({ ...f.snapshot(), phase: "blocked" });
        const binding = {
          environmentId,
          currentVersion: original.currentVersion,
          expectedInstalledSource: input.expectedInstalledSource,
          targetSource: input.targetSource,
          stagedHandle: evidence === "another binding" ? "other-stage" : original.stagedHandle!,
        };
        f.setNative({
          state: evidence === "accepted" || evidence === "unreadable" ? "blocked" : "rejected",
          operationId: input.operationId,
          ...(evidence === "unreadable" ? {} : { binding }),
          ...(evidence === "accepted" ? { updateId: input.operationId } : {}),
        });
        if (evidence === "changed consent")
          yield* f.service.enroll({
            enrollment: { ...enrollment, continueRunningThreads: true },
            expectedEnrollmentId: enrollment.enrollmentId,
          });

        const stage = vi.spyOn(f.updates, "stageExact");
        yield* f.service.follow;
        expect(f.follower()?.operation?.operationId).toBe(input.operationId);
        expect(f.operations.size).toBe(1);
        expect(stage).not.toHaveBeenCalled();
        expect(f.install).not.toHaveBeenCalled();
        expect((yield* f.service.status()).follower?.state).toBe("prepare-blocked");
      }),
  );

  it.effect("keeps the current stage while the next laptop source lacks a qualified package", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      yield* f.service.stage(input);
      f.replaceExact.mockReturnValue(
        Effect.succeed({ ...f.snapshot(), phase: "blocked", message: "Package not qualified." }),
      );
      const reported = yield* f.service.leader({
        ...leaderInput,
        committedSource: "c".repeat(40),
        expectedLeaderRevision: null,
      });
      yield* f.service.follow;
      expect(f.replaceExact).toHaveBeenCalledWith(
        {
          targetSource: "c".repeat(40),
          replace: expect.objectContaining({
            stagedHandle: "staged-handle",
            sourceSha: input.targetSource,
          }),
        },
        {
          followerEnrollmentId: enrollment.enrollmentId,
          continueRunningThreads: enrollment.continueRunningThreads,
          leader: {
            committedSource: "c".repeat(40),
            committedTree: leaderInput.committedTree,
            publishedAt: reported.follower?.leaderPublishedAt,
            revision: reported.follower?.leaderReport?.revision,
          },
        },
      );
      expect(f.retireStaged).not.toHaveBeenCalled();
      expect(f.snapshot().stagedHandle).toBe("staged-handle");
      expect((yield* f.service.status()).follower?.reason).toBe("Package not qualified.");
    }),
  );

  it.effect("replaces a different stage using its exact handle and installed source binding", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      yield* f.service.stage(input);
      f.retireStaged.mockImplementation(() =>
        Effect.sync(() => {
          const { stagedHandle: _handle, provenance: _provenance, ...rest } = f.snapshot();
          f.setUpdate({ ...rest, phase: "no-new" });
          return { retired: true };
        }),
      );
      f.quiet.set({ lastInputAt: 0 });
      yield* f.service.leader({ ...leaderInput, committedSource: "c".repeat(40) });
      yield* f.service.follow;
      expect(f.retireStaged).toHaveBeenCalledTimes(1);
      expect(f.retireStaged.mock.calls[0]![0]).toMatchObject({
        targetSource: input.targetSource,
        stagedHandle: "staged-handle",
        expectedInstalledSource: input.expectedInstalledSource,
      });
      expect(f.snapshot().provenance?.sourceSha).toBe("c".repeat(40));
      expect((yield* f.service.status()).follower?.state).toBe("waiting-for-quiet");
    }),
  );

  it.effect("stays idle on the laptop's build and backs off a failed preparation", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      yield* f.service.leader({ ...leaderInput, committedSource: input.expectedInstalledSource });
      yield* f.service.follow;
      expect((yield* f.service.status()).follower?.state).toBe("current");
      const stageExact = vi
        .spyOn(f.updates, "stageExact")
        .mockReturnValue(
          Effect.succeed({ ...f.snapshot(), phase: "blocked", message: "Not qualified yet." }),
        );
      yield* f.service.leader(leaderInput);
      yield* f.service.follow;
      expect((yield* f.service.status()).follower).toMatchObject({
        state: "prepare-blocked",
        reason: "Not qualified yet.",
      });
      yield* f.service.follow;
      expect((yield* f.service.status()).follower).toMatchObject({
        state: "prepare-blocked",
        notBefore: isoAt(FOLLOWER_STAGE_RETRY_MS),
      });
      expect(stageExact).toHaveBeenCalledTimes(1);
      yield* TestClock.adjust(FOLLOWER_STAGE_RETRY_MS);
      yield* f.service.follow;
      expect(stageExact).toHaveBeenCalledTimes(2);
    }),
  );

  it.effect("accepts a laptop's source only from the enrolled laptop", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      const refused = yield* f.service
        .leader({ ...leaderInput, enrollmentId: "44444444-4444-4444-8444-444444444444" })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("not-enrolled");
      expect(f.follower()).toBeNull();
    }),
  );

  it.effect("refuses a delayed leader write after the original enrollment is replaced", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      const start = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const transact = f.store.transactFollower;
      vi.spyOn(f.store, "transactFollower").mockImplementationOnce(async (change) => {
        start.resolve();
        await release.promise;
        return transact(change);
      });
      const delayed = yield* f.service.leader(leaderInput).pipe(Effect.result, Effect.forkScoped);
      yield* Effect.promise(() => start.promise);
      const replacement = { ...enrollment, enrollmentId: "44444444-4444-4444-8444-444444444444" };
      yield* f.service.enroll({
        enrollment: replacement,
        expectedEnrollmentId: enrollment.enrollmentId,
      });
      release.resolve();
      const result = yield* Fiber.join(delayed);
      expect(result._tag).toBe("Failure");
      expect(f.follower()).toBeNull();
      const next = yield* f.service.leader({
        ...leaderInput,
        enrollmentId: replacement.enrollmentId,
        committedSource: "d".repeat(40),
      });
      expect(next.follower?.leaderSource).toBe("d".repeat(40));
    }),
  );

  it.effect("treats a laptop report recorded without its source tree as no report", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const stageExact = vi.spyOn(f.updates, "stageExact");
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      f.quiet.set({ lastInputAt: 0 });
      f.setFollower({
        schema: 1,
        leader: {
          enrollmentId: enrollment.enrollmentId,
          committedSource: input.targetSource,
          publishedAt: isoAt(0),
        },
        operation: null,
        lastAutomaticActivationAt: null,
      });
      yield* f.service.follow;
      expect((yield* f.service.status()).follower).toMatchObject({
        leaderSource: null,
        state: "waiting-for-leader",
      });
      expect(stageExact).not.toHaveBeenCalled();
      // The laptop's next report carries its tree and replaces the record.
      yield* f.service.leader(leaderInput);
      expect(f.follower()?.leader?.committedTree).toBe(leaderInput.committedTree);
      yield* f.service.follow;
      expect(stageExact).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("holds a host already installed ahead of the laptop instead of going back", () =>
    Effect.gen(function* () {
      const relations: Array<{ base: string; head: string }> = [];
      const f = yield* fixture({
        relation: (pair) =>
          Effect.sync(() => {
            relations.push(pair);
            return {
              repository: "Jones-Systems/Jones-Code" as const,
              ...pair,
              relation: "ahead" as const,
              observedAt: isoAt(0),
            };
          }),
      });
      const stageExact = vi.spyOn(f.updates, "stageExact");
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      yield* f.service.leader(leaderInput);
      yield* f.service.follow;
      expect(relations).toEqual([
        { base: input.targetSource, head: input.expectedInstalledSource },
      ]);
      expect((yield* f.service.status()).follower).toMatchObject({
        state: "waiting-for-leader",
        reason: expect.stringContaining("newer build than the last one the laptop reported"),
        newerThanSource: input.targetSource,
      });
      expect(stageExact).not.toHaveBeenCalled();
      expect(f.install).not.toHaveBeenCalled();
    }),
  );
});

it.effect("backs off a refused retirement and retries it under the same identity", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
    yield* f.service.stage(input);
    f.retireStaged.mockReturnValue(
      Effect.succeed({ retired: false, reason: "An update operation is still active." }),
    );
    yield* f.service.leader({
      enrollmentId: enrollment.enrollmentId,
      environmentId,
      repository: "Jones-Systems/Jones-Code",
      committedSource: "c".repeat(40),
      committedTree: "d".repeat(40),
    });
    yield* f.service.follow;
    yield* f.service.follow;
    expect(f.retireStaged).toHaveBeenCalledTimes(1);
    expect((yield* f.service.status()).follower).toMatchObject({
      state: "prepare-blocked",
      notBefore: DateTime.formatIso(DateTime.makeUnsafe(FOLLOWER_STAGE_RETRY_MS)),
    });
    yield* TestClock.adjust(FOLLOWER_STAGE_RETRY_MS);
    yield* f.service.follow;
    expect(f.retireStaged).toHaveBeenCalledTimes(2);
    expect(f.retireStaged.mock.calls[1]![0].operationId).toBe(
      f.retireStaged.mock.calls[0]![0].operationId,
    );
    expect(f.snapshot().provenance?.sourceSha).toBe(input.targetSource);
  }),
);

describe("plan-managed follower targets", () => {
  const directive = {
    directiveId: "55555555-5555-4555-8555-555555555555",
    enrollmentId: enrollment.enrollmentId,
    environmentId,
    repository: "Jones-Systems/Jones-Code" as const,
    targetSource: input.targetSource,
    targetTree: "c".repeat(40),
    expectedDirectiveId: null,
  };
  const replacementEnrollment = {
    ...enrollment,
    enrollmentId: "99999999-9999-4999-8999-999999999999",
  };
  it.effect(
    "fences a delayed setup before it arrives, keeps current policy, and retains the exact fence after restart",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        yield* f.service.planDirective(directive);
        const captured = {
          ...directive,
          directiveId: "66666666-6666-4666-8666-666666666666",
          targetTree: "d".repeat(40),
          expectedDirectiveId: directive.directiveId,
        };
        const policy = f.follower()!.directive;
        const installed = f.snapshot().installedSource;
        expect((yield* f.service.status()).fencePlanDirective).toBe(1);
        expect((yield* f.service.releaseDirective(captured).pipe(Effect.flip)).reason).toBe(
          "conflict",
        );
        yield* f.service.fenceDirective(captured); // Lose the first reply.
        const restarted = yield* f.create();
        expect((yield* restarted.fenceDirective(captured)).directiveFence).toEqual({
          protocol: 1,
          input: captured,
          outcome: "fenced",
        });
        expect(
          (yield* restarted
            .fenceDirective({ ...captured, expectedDirectiveId: null })
            .pipe(Effect.flip)).reason,
        ).toBe("conflict");
        expect((yield* restarted.planDirective(captured).pipe(Effect.flip)).reason).toBe(
          "conflict",
        );
        expect((yield* restarted.releaseDirective(captured).pipe(Effect.flip)).reason).toBe(
          "conflict",
        );
        expect(f.follower()?.directive).toEqual(policy);
        expect(f.snapshot().installedSource).toEqual(installed);
        expect(f.install).not.toHaveBeenCalled();
        const later = { ...captured, directiveId: "77777777-7777-4777-8777-777777777777" };
        expect((yield* restarted.planDirective(later)).follower?.planDirective?.directiveId).toBe(
          later.directiveId,
        );
      }),
  );

  it.effect(
    "publishes only confirmed setup status and refreshes policy after an exact apply retry",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        yield* f.service.planDirective(directive);
        const retained = f.follower();
        const readConfirmedFollower = vi
          .spyOn(f.store, "withConfirmedOperationRoute")
          .mockRejectedValueOnce(new Error("Directory sync refused."));
        expect((yield* f.service.status().pipe(Effect.flip)).reason).toBe("storage");
        expect(readConfirmedFollower).toHaveBeenCalledOnce();
        f.refreshPolicy.mockClear();
        const replay = yield* f.service.planDirective(directive);
        expect(replay.follower?.planDirective?.directiveId).toBe(directive.directiveId);
        expect(f.refreshPolicy).toHaveBeenCalledOnce();
        expect(f.follower()).toBe(retained);
      }),
  );

  it.effect("durably denies Round 1 replay after fencing and restoring an old enrollment", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "jones-fence-rollback-" });
        const store = createFleetHostStore(home);
        const f = yield* fixture({ store });
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        yield* f.service.planDirective(directive);
        const delayed = {
          ...directive,
          directiveId: "66666666-6666-4666-8666-666666666666",
          expectedDirectiveId: directive.directiveId,
        };
        yield* f.service.enroll({
          enrollment: replacementEnrollment,
          expectedEnrollmentId: enrollment.enrollmentId,
        });
        yield* f.service.leader({
          environmentId,
          enrollmentId: replacementEnrollment.enrollmentId,
          repository: directive.repository,
          committedSource: directive.targetSource,
          committedTree: directive.targetTree,
        });
        const policy = (yield* f.service.status()).follower;
        f.refreshPolicy.mockClear();

        // Round 1 (5cd471f61e44) reads the same journal with no fencedDirectives field in its schema.
        const { fencedDirectives: _unsupported, ...roundOneFields } = FleetFollowerRecord.fields;
        const isRoundOneFollower = Schema.is(Schema.Struct(roundOneFields));
        const journal = path.join(home, "runtime", "jones-fleet", "follower.json");
        const before = yield* Effect.promise(() => read(journal, isRoundOneFollower));
        expect(before).not.toBeNull();
        expect(before?.directive?.directiveId).toBe(delayed.expectedDirectiveId);
        expect(before?.releasedDirectives?.includes(delayed.directiveId) ?? false).toBe(false);
        const fenced = yield* f.service.fenceDirective(delayed);
        const evidence = { protocol: 1, input: delayed, outcome: "fenced" };
        expect(fenced.directiveFence).toEqual(evidence);
        expect(fenced.follower).toEqual(policy);
        expect(fenced.enrollment).toEqual(replacementEnrollment);
        expect(f.refreshPolicy).not.toHaveBeenCalled();
        expect(f.install).not.toHaveBeenCalled();
        const bytes = yield* fs.readFileString(journal);
        const after = yield* Effect.promise(() => read(journal, isRoundOneFollower));
        expect(after).toMatchObject({ ...before, releasedDirectives: [delayed.directiveId] });

        const saved = yield* fs.stat(journal);
        const restarted = yield* fixture({ store: createFleetHostStore(home) });
        expect((yield* restarted.service.fenceDirective(delayed)).directiveFence).toEqual(evidence);
        expect(
          (yield* restarted.service
            .fenceDirective({ ...delayed, targetTree: "d".repeat(40) })
            .pipe(Effect.flip)).reason,
        ).toBe("conflict");
        expect(Option.getOrThrow((yield* fs.stat(journal)).ino)).toBe(Option.getOrThrow(saved.ino));
        yield* restarted.service.enroll({
          enrollment,
          expectedEnrollmentId: replacementEnrollment.enrollmentId,
        });
        expect((yield* restarted.service.status()).follower?.planDirective?.directiveId).toBe(
          delayed.expectedDirectiveId,
        );
        expect((yield* restarted.service.planDirective(delayed).pipe(Effect.flip)).reason).toBe(
          "conflict",
        );

        // A delayed request that passed the initial read is still refused by the Round 1 CAS.
        yield* Effect.promise(() =>
          expect(
            store.editFollower((old) => {
              if (
                (old?.directive?.directiveId ?? null) !== delayed.expectedDirectiveId ||
                old?.releasedDirectives?.includes(delayed.directiveId)
              )
                throw new Error("The update-plan directive changed before it could be saved.");
              return old!;
            }),
          ).rejects.toThrow("The update-plan directive changed before it could be saved."),
        );
        expect(yield* fs.readFileString(journal)).toBe(bytes);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("upgrades an exact fence-only record and refuses an ambiguous legacy release", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      yield* f.service.planDirective(directive);
      const delayed = {
        ...directive,
        directiveId: "66666666-6666-4666-8666-666666666666",
        expectedDirectiveId: directive.directiveId,
      };
      yield* f.service.fenceDirective(delayed);
      const { releasedDirectives: _pairedDenial, ...record } = f.follower()!;
      const { directiveId, bindingHash } = record.fencedDirectives![0]!;
      const fenceOnly = { ...record, fencedDirectives: [{ directiveId, bindingHash }] };
      const ambiguous = { ...fenceOnly, releasedDirectives: [directiveId] };
      f.setFollower(ambiguous);
      expect((yield* f.service.fenceDirective(delayed).pipe(Effect.flip)).reason).toBe("conflict");
      expect(f.follower()).toBe(ambiguous);

      f.setFollower(fenceOnly);
      expect((yield* f.service.fenceDirective(delayed)).directiveFence?.outcome).toBe("fenced");
      expect(f.follower()?.releasedDirectives).toEqual([directiveId]);
      expect(f.follower()?.directive).toEqual(record.directive);
      expect((yield* f.service.fenceDirective(delayed)).directiveFence?.outcome).toBe("fenced");
    }),
  );

  it.effect("uses exact applied and superseded evidence over a contradictory old fence", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      yield* f.service.fenceDirective(directive);
      const { directiveId, bindingHash } = f.follower()!.fencedDirectives![0]!;
      f.setFollower(null);
      yield* f.service.planDirective(directive);
      // The preceding writer could apply this request while a fence-only record existed.
      const active = { ...f.follower()!, fencedDirectives: [{ directiveId, bindingHash }] };
      f.setFollower(active);
      expect((yield* f.service.fenceDirective(directive)).directiveFence).toMatchObject({
        outcome: "applied",
        directive: active.directive,
      });
      expect(f.follower()).toBe(active);
      const successor = {
        ...directive,
        directiveId: "66666666-6666-4666-8666-666666666666",
        expectedDirectiveId: directive.directiveId,
      };
      yield* f.service.planDirective(successor);
      const superseded = f.follower();
      expect((yield* f.service.fenceDirective(directive)).directiveFence?.outcome).toBe(
        "superseded",
      );
      expect(f.follower()).toBe(superseded);
    }),
  );

  it.effect("returns exact applied or superseded setup evidence after a lost send reply", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      yield* f.service.planDirective(directive); // Lose the reply after the host applied the grant.
      const restarted = yield* f.create();
      const before = f.follower();
      const applied = yield* restarted.fenceDirective(directive);
      expect(applied.directiveFence).toMatchObject({
        protocol: 1,
        input: directive,
        outcome: "applied",
        directive: { directiveId: directive.directiveId, targetTree: directive.targetTree },
      });
      expect(f.follower()).toBe(before);
      const successor = {
        ...directive,
        directiveId: "66666666-6666-4666-8666-666666666666",
        expectedDirectiveId: directive.directiveId,
      };
      yield* restarted.planDirective(successor);
      const after = f.follower();
      expect((yield* restarted.fenceDirective(directive)).directiveFence).toEqual({
        protocol: 1,
        input: directive,
        outcome: "superseded",
      });
      expect(
        (yield* restarted
          .fenceDirective({ ...directive, targetTree: "d".repeat(40) })
          .pipe(Effect.flip)).reason,
      ).toBe("conflict");
      expect(
        (yield* restarted
          .planDirective({ ...directive, expectedDirectiveId: successor.directiveId })
          .pipe(Effect.flip)).reason,
      ).toBe("conflict");
      expect(f.follower()).toBe(after);
      expect(f.snapshot().installedSource).toEqual(installedSource);
      expect(f.install).not.toHaveBeenCalled();
    }),
  );

  it.effect("recovers exact applied and superseded setup across same-host re-enrollment", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      yield* f.service.planDirective(directive);
      const successor = {
        ...directive,
        directiveId: "66666666-6666-4666-8666-666666666666",
        expectedDirectiveId: directive.directiveId,
      };
      yield* f.service.planDirective(successor);
      yield* f.service.enroll({
        enrollment: replacementEnrollment,
        expectedEnrollmentId: enrollment.enrollmentId,
      });
      const before = f.follower();
      const recovered = yield* f.service.fenceDirective(successor);
      expect(recovered.directiveFence).toEqual({
        protocol: 1,
        input: successor,
        outcome: "applied",
        directive: before?.directive,
      });
      expect(recovered.follower?.planDirective).toBeUndefined();
      expect((yield* f.service.fenceDirective(directive)).directiveFence).toEqual({
        protocol: 1,
        input: directive,
        outcome: "superseded",
      });
      expect(
        (yield* f.service
          .fenceDirective({ ...successor, expectedDirectiveId: null })
          .pipe(Effect.flip)).reason,
      ).toBe("conflict");
      expect((yield* f.service.planDirective(successor).pipe(Effect.flip)).reason).toBe(
        "not-enrolled",
      );
      expect((yield* f.service.releaseDirective(successor).pipe(Effect.flip)).reason).toBe(
        "not-enrolled",
      );
      expect(f.follower()).toBe(before);

      const active = {
        ...directive,
        directiveId: "77777777-7777-4777-8777-777777777777",
        enrollmentId: replacementEnrollment.enrollmentId,
      };
      yield* f.service.planDirective(active);
      const replaced = f.follower();
      // The successor now has only a release ID. It no longer proves the exact old request.
      expect(replaced?.releasedDirectives).toEqual([successor.directiveId]);
      expect((yield* f.service.fenceDirective(successor).pipe(Effect.flip)).reason).toBe(
        "conflict",
      );
      // The remaining predecessor history has lost its copy of the issued directive.
      expect((yield* f.service.fenceDirective(directive).pipe(Effect.flip)).reason).toBe(
        "conflict",
      );
      expect(f.follower()).toBe(replaced);

      const unseen = {
        ...directive,
        directiveId: "88888888-8888-4888-8888-888888888888",
        expectedDirectiveId: successor.directiveId,
      };
      expect((yield* f.service.fenceDirective(unseen)).directiveFence).toEqual({
        protocol: 1,
        input: unseen,
        outcome: "fenced",
      });
      expect((yield* f.service.status()).follower?.planDirective?.directiveId).toBe(
        active.directiveId,
      );
      expect(f.follower()).toMatchObject({
        ...replaced,
        releasedDirectives: [successor.directiveId, unseen.directiveId],
      });
    }),
  );

  it.effect("requires a qualified service and the exact connected environment to fence", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      for (const [serviceMode, fleetOperationsSupported] of [
        [false, true],
        [true, false],
      ] as const) {
        const unqualified = yield* makeFleetUpdates({
          environmentId,
          serviceMode,
          store: f.store,
          updates: { ...f.updates, fleetOperationsSupported },
          quiet: f.quiet,
        });
        const status = yield* unqualified.status();
        expect(status.fencePlanDirective).toBeUndefined();
        expect(status.fenceHistoricalPlanDirective).toBeUndefined();
        expect((yield* unqualified.fenceDirective(directive).pipe(Effect.flip)).reason).toBe(
          "binding",
        );
      }

      const otherEnvironment = EnvironmentId.make("different-fleet-host");
      expect(
        (yield* f.service
          .fenceDirective({ ...directive, environmentId: otherEnvironment })
          .pipe(Effect.flip)).reason,
      ).toBe("binding");
      expect(f.follower()).toBeNull();
    }),
  );

  it.effect(
    "fences an unseen historical setup through the authenticated route on a disabled host",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const home = yield* fs.makeTempDirectoryScoped({ prefix: "jones-fence-http-" });
          const store = createFleetHostStore(home);
          const f = yield* fixture({ store });
          const api = HttpApi.make("environment").add(EnvironmentHttpApi.groups.jonesFleetUpdates);
          const auth = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
            authenticateHttpRequest: (request) => {
              if (request.headers.authorization === undefined)
                return Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError());
              return Effect.succeed({
                sessionId: AuthSessionId.make("fleet-fixture-session"),
                subject: "fleet-fixture",
                method: "bearer-access-token",
                scopes: [
                  AuthOrchestrationReadScope,
                  ...(request.headers.authorization === "Bearer fixture-operator"
                    ? [AuthOrchestrationOperateScope]
                    : []),
                ],
              });
            },
          });
          const routes = HttpApiBuilder.layer(api).pipe(
            Layer.provide(fleetUpdatesHttpApiLayer),
            Layer.provide(Layer.succeed(FleetUpdates, f.service)),
            Layer.provide(AuthHttp.layerAuthenticatedAuth),
            Layer.provide(auth),
            Layer.provide(HttpServer.layerServices),
          );
          const app = yield* Effect.acquireRelease(
            Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
            (app) => Effect.promise(() => app.dispose()),
          );
          const operator = "Bearer fixture-operator";
          const fence = (authorization?: string, payload: unknown = directive) =>
            Effect.promise(() =>
              app.handler(
                new Request(`http://fixture${FLEET_UPDATES_HTTP_BASE}/plan-directive/fence`, {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    ...(authorization === undefined ? {} : { authorization }),
                  },
                  body: JSON.stringify(payload),
                }),
              ),
            );

          // With no enrollment file, the host cannot bind the request to a persisted enrollment.
          const unenrolled = yield* fence(operator);
          expect(unenrolled.status).toBe(409);
          expect(yield* Effect.promise(() => unenrolled.json())).toMatchObject({
            reason: "not-enrolled",
          });
          expect(yield* Effect.promise(store.readFollower)).toBeNull();

          const disabled = { ...replacementEnrollment, enabled: false };
          yield* Effect.promise(() =>
            store.editEnrollment(() => ({
              ...disabled,
              environmentId: EnvironmentId.make("different-fleet-host"),
            })),
          );
          const foreign = yield* fence(operator);
          expect(foreign.status).toBe(409);
          expect(yield* Effect.promise(() => foreign.json())).toMatchObject({
            reason: "not-enrolled",
          });
          expect(yield* Effect.promise(store.readFollower)).toBeNull();

          // A disabled enrollment still identifies this host even without a follower journal.
          yield* f.service.enroll({
            enrollment: disabled,
            expectedEnrollmentId: disabled.enrollmentId,
          });
          expect((yield* fence()).status).toBe(401);
          expect((yield* fence("Bearer fixture-reader")).status).toBe(403);
          expect(
            (yield* fence(operator, { ...directive, repository: "fixture/other" })).status,
          ).toBe(400);
          expect(yield* Effect.promise(store.readFollower)).toBeNull();

          const response = yield* fence(operator);
          expect(response.status).toBe(200);
          expect(response.headers.get("cache-control")).toBe("no-store");
          expect(yield* Effect.promise(() => response.json())).toEqual({
            ...(yield* f.service.status()),
            fencePlanDirective: 1,
            fenceHistoricalPlanDirective: 1,
            enrollment: disabled,
            directiveFence: { protocol: 1, input: directive, outcome: "fenced" },
          });
          expect(yield* Effect.promise(store.readFollower)).toEqual({
            schema: 1,
            leader: null,
            operation: null,
            lastAutomaticActivationAt: null,
            fencedDirectives: [
              {
                directiveId: directive.directiveId,
                bindingHash: expect.any(String),
                rollbackDenied: true,
              },
            ],
            releasedDirectives: [directive.directiveId],
          });
          const disabledRequest = { ...directive, enrollmentId: disabled.enrollmentId };
          expect((yield* f.service.planDirective(disabledRequest).pipe(Effect.flip)).reason).toBe(
            "not-enrolled",
          );
          expect(
            (yield* f.service.releaseDirective(disabledRequest).pipe(Effect.flip)).reason,
          ).toBe("not-enrolled");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("replaces an inactive enrollment's directive without restoring it on release", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      const predecessor = { ...directive, directiveId: "44444444-4444-4444-8444-444444444444" };
      yield* f.service.planDirective(predecessor);
      const retained = f.follower()!.directiveHistory![0];
      const first = { ...directive, expectedDirectiveId: predecessor.directiveId };
      yield* f.service.planDirective(first);
      yield* f.service.follow;
      expect((yield* f.service.status()).follower?.planDirective?.directiveId).toBe(
        first.directiveId,
      );

      const replacement = { ...enrollment, enrollmentId: "66666666-6666-4666-8666-666666666666" };
      yield* f.service.enroll({
        enrollment: replacement,
        expectedEnrollmentId: enrollment.enrollmentId,
      });
      const oldPolicy = f.follower();
      expect(oldPolicy?.directive?.directiveId).toBe(first.directiveId);
      yield* f.service.follow;
      expect((yield* f.service.status()).follower?.planDirective).toBeUndefined();
      expect((yield* f.service.planDirective(first).pipe(Effect.flip)).reason).toBe("not-enrolled");
      expect(f.follower()).toBe(oldPolicy);

      const second = {
        ...directive,
        directiveId: "77777777-7777-4777-8777-777777777777",
        enrollmentId: replacement.enrollmentId,
      };
      expect((yield* f.service.planDirective(second)).releasableDirectiveId).toBe(
        second.directiveId,
      );
      expect(f.follower()?.directiveHistory).toEqual([
        retained,
        { directiveId: second.directiveId, prior: null },
      ]);
      expect(f.follower()?.releasedDirectives).toEqual([first.directiveId]);
      expect((yield* f.service.releaseDirective(second)).follower?.planDirective).toBeUndefined();
      expect(f.follower()?.directive).toBeUndefined();
      expect(f.follower()?.directiveHistory).toEqual([retained]);
      expect(
        (yield* f.service
          .planDirective({ ...second, directiveId: first.directiveId })
          .pipe(Effect.flip)).reason,
      ).toBe("conflict");
    }),
  );

  it.effect("rechecks enrollment at the release boundary", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      yield* f.service.planDirective(directive);
      const before = f.follower();
      vi.spyOn(f.updates, "state").mockReturnValueOnce(
        Effect.promise(() =>
          f.store.editEnrollment(() => ({
            ...enrollment,
            enrollmentId: "66666666-6666-4666-8666-666666666666",
          })),
        ).pipe(Effect.as(f.snapshot())),
      );
      expect((yield* f.service.releaseDirective(directive).pipe(Effect.flip)).reason).toBe(
        "not-enrolled",
      );
      expect(f.follower()).toBe(before);
    }),
  );

  it.effect("shares release capacity between fences and applied history", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      yield* f.service.planDirective(directive);
      const releasedDirectives = Array.from(
        { length: 126 },
        (_, index) => `22222222-2222-4222-8222-${String(index).padStart(12, "0")}`,
      );
      f.setFollower({ ...f.follower()!, releasedDirectives });
      const delayed = {
        ...directive,
        directiveId: "66666666-6666-4666-8666-666666666666",
        expectedDirectiveId: directive.directiveId,
      };
      expect((yield* f.service.fenceDirective(delayed)).directiveFence?.outcome).toBe("fenced");
      const full = f.follower();
      const extra = { ...delayed, directiveId: "77777777-7777-4777-8777-777777777777" };
      expect((yield* f.service.planDirective(extra).pipe(Effect.flip)).reason).toBe("storage");
      expect((yield* f.service.fenceDirective(extra).pipe(Effect.flip)).reason).toBe("storage");
      expect(f.follower()).toBe(full);
      expect((yield* f.service.releaseDirective(directive)).releasedDirectiveId).toBe(
        directive.directiveId,
      );
      expect(f.follower()?.releasedDirectives).toEqual([
        ...releasedDirectives,
        delayed.directiveId,
        directive.directiveId,
      ]);
      expect(f.follower()?.directiveHistory).toEqual([]);
      expect((yield* f.service.fenceDirective(delayed)).directiveFence?.outcome).toBe("fenced");
    }),
  );

  describe("stale directive expiry", () => {
    const relating =
      (relations: Record<string, "ahead" | "behind" | "unknown">, seen: string[] = []) =>
      (pair: { readonly base: string; readonly head: string }) =>
        Effect.sync(() => {
          seen.push(pair.base);
          return {
            repository: "Jones-Systems/Jones-Code" as const,
            ...pair,
            relation: relations[pair.base] ?? ("unknown" as const),
            observedAt: isoAt(0),
          };
        });

    it.effect("expires a hold older than the verified running build and denies its replay", () =>
      Effect.gen(function* () {
        const f = yield* fixture({ relation: relating({ [directive.targetSource]: "ahead" }) });
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        yield* f.service.planDirective(directive);
        f.refreshPolicy.mockClear();
        yield* f.service.follow;
        expect(f.follower()?.directive).toBeUndefined();
        expect(f.follower()?.releasedDirectives).toEqual([directive.directiveId]);
        expect(f.refreshPolicy).toHaveBeenCalled();
        expect((yield* f.service.status()).follower).toMatchObject({
          state: "waiting-for-leader",
          reason: expect.stringContaining("hold expired"),
          newerThanSource: directive.targetSource,
        });
        expect((yield* f.service.planDirective(directive).pipe(Effect.flip)).reason).toBe(
          "conflict",
        );
        // The Laptop's own later release of the same directive is an idempotent replay.
        expect((yield* f.service.releaseDirective(directive)).releasedDirectiveId).toBe(
          directive.directiveId,
        );
        expect(f.install).not.toHaveBeenCalled();
      }),
    );

    it.effect.each([
      ["an unproved relation", {}, undefined],
      ["a directive target that is not older", { [input.targetSource]: "behind" }, undefined],
      [
        "a newer laptop report the follower would install",
        { [input.targetSource]: "ahead", ["f".repeat(40)]: "behind" },
        "f".repeat(40),
      ],
    ] as const)("keeps the hold for %s", ([, relations, leaderSource]) =>
      Effect.gen(function* () {
        const f = yield* fixture({ relation: relating(relations) });
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        if (leaderSource !== undefined)
          yield* f.service.leader({
            enrollmentId: enrollment.enrollmentId,
            environmentId,
            repository: "Jones-Systems/Jones-Code",
            committedSource: leaderSource,
            committedTree: "c".repeat(40),
          });
        yield* f.service.planDirective(directive);
        yield* f.service.follow;
        expect(f.follower()?.directive?.directiveId).toBe(directive.directiveId);
        expect((yield* f.service.status()).follower?.reason).toContain(
          "Managed by the Laptop's update plan",
        );
      }),
    );

    it.effect("keeps the hold while host install work is active", () =>
      Effect.gen(function* () {
        const f = yield* fixture({ relation: relating({ [directive.targetSource]: "ahead" }) });
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        yield* f.service.planDirective(directive);
        f.setUpdate({ ...f.snapshot(), phase: "installing" });
        yield* f.service.follow;
        expect(f.follower()?.directive?.directiveId).toBe(directive.directiveId);
      }),
    );
  });

  it.effect("restores the exact prior directive and prevents a late replay", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      yield* f.service.planDirective(directive);
      const successor = {
        ...directive,
        directiveId: "66666666-6666-4666-8666-666666666666",
        expectedDirectiveId: directive.directiveId,
      };
      yield* f.service.planDirective(successor);
      expect((yield* f.service.releaseDirective(directive).pipe(Effect.flip)).reason).toBe(
        "conflict",
      );
      const result = yield* f.service.releaseDirective(successor);
      expect(result.releasedDirectiveId).toBe(successor.directiveId);
      expect(result.follower?.planDirective?.directiveId).toBe(directive.directiveId);
      expect((yield* f.service.releaseDirective(successor)).releasedDirectiveId).toBe(
        successor.directiveId,
      );
      expect((yield* f.service.planDirective(successor).pipe(Effect.flip)).reason).toBe("conflict");
      expect(
        (yield* f.service.releaseDirective(directive)).follower?.planDirective,
      ).toBeUndefined();
    }),
  );

  it.effect("replays a release after restart without rewriting the follower journal", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "jones-release-replay-" });
        const f = yield* fixture({ store: createFleetHostStore(home) });
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        yield* f.service.planDirective(directive);
        yield* f.service.releaseDirective(directive);

        const journal = path.join(home, "runtime", "jones-fleet", "follower.json");
        const before = yield* fs.stat(journal);
        const restarted = yield* fixture({ store: createFleetHostStore(home) });
        const status = yield* restarted.service.status();
        expect(status.releasedDirectiveId).toBeUndefined();
        expect(status.releasableDirectiveId).toBeUndefined();
        const replay = yield* restarted.service.releaseDirective(directive);
        expect(replay.releasedDirectiveId).toBe(directive.directiveId);
        expect(replay.follower?.planDirective).toBeUndefined();
        const after = yield* fs.stat(journal);
        expect(Option.getOrThrow(after.ino)).toBe(Option.getOrThrow(before.ino));
        expect(Option.getOrThrow(after.mtime).getTime()).toBe(
          Option.getOrThrow(before.mtime).getTime(),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("preserves a legacy directive with unknown predecessor history", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      yield* f.service.planDirective(directive);
      const { directiveHistory: _unrecorded, ...legacy } = f.follower()!;
      f.setFollower(legacy);
      expect((yield* f.service.status()).releasableDirectiveId).toBeUndefined();
      expect((yield* f.service.releaseDirective(directive).pipe(Effect.flip)).reason).toBe(
        "conflict",
      );
      expect(f.follower()).toEqual(legacy);
    }),
  );

  it.effect(
    "persists an idempotent directive without changing enrollment and excludes both campaign paths",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        const stage = vi.spyOn(f.updates, "stageExact");
        const first = yield* f.service.planDirective(directive);
        expect(first.planDirectiveProtocol).toBe(1);
        expect(first.enrollment).toEqual(enrollment);
        expect(first.follower?.planDirective).toMatchObject({
          directiveId: directive.directiveId,
          mode: "manual-review",
        });
        expect((yield* f.service.planDirective(directive)).follower?.planDirective).toEqual(
          first.follower?.planDirective,
        );
        expect(
          (yield* f.service
            .planDirective({ ...directive, targetSource: "d".repeat(40) })
            .pipe(Effect.flip)).reason,
        ).toBe("conflict");
        expect(
          (yield* f.service
            .planDirective({
              ...directive,
              directiveId: "66666666-6666-4666-8666-666666666666",
              expectedDirectiveId: null,
            })
            .pipe(Effect.flip)).reason,
        ).toBe("conflict");
        expect((yield* f.service.stage(input).pipe(Effect.flip)).reason).toBe("conflict");
        f.operations.set(input.operationId, {
          input,
          currentVersion: "old-version",
          continueRunningThreads: false,
          phase: "staged",
          stagedHandle: "stage",
        });
        expect(
          (yield* f.service
            .activate({
              environmentId,
              enrollmentId: enrollment.enrollmentId,
              operationId: input.operationId,
            })
            .pipe(Effect.flip)).reason,
        ).toBe("conflict");
        yield* f.service.follow;
        expect(stage).not.toHaveBeenCalled();
        expect(f.install).not.toHaveBeenCalled();
      }),
  );
  it.effect(
    "survives restart and legacy leader publication, then resumes on a later different source",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
        yield* f.service.leader({
          environmentId,
          enrollmentId: enrollment.enrollmentId,
          repository: "Jones-Systems/Jones-Code",
          committedSource: "d".repeat(40),
          committedTree: "e".repeat(40),
        });
        yield* f.service.planDirective(directive);
        const savedDirective = f.follower()?.directive;
        const stage = vi.spyOn(f.updates, "stageExact");
        const restarted = yield* f.create();
        yield* restarted.follow;
        expect(stage).not.toHaveBeenCalled();
        expect(f.install).not.toHaveBeenCalled();
        expect(f.operations.size).toBe(0);
        yield* restarted.leader({
          environmentId,
          enrollmentId: enrollment.enrollmentId,
          repository: "Jones-Systems/Jones-Code",
          committedSource: directive.targetSource,
          committedTree: directive.targetTree,
        });
        yield* restarted.follow;
        expect(stage).not.toHaveBeenCalled();
        expect(f.install).not.toHaveBeenCalled();
        expect(f.retireStaged).not.toHaveBeenCalled();
        expect(f.operations.size).toBe(0);
        expect(f.follower()?.directive).toEqual(savedDirective);
        expect((yield* restarted.status()).follower).toMatchObject({
          state: "waiting-for-leader",
          planDirective: { directiveId: directive.directiveId },
        });
        yield* restarted.leader({
          environmentId,
          enrollmentId: enrollment.enrollmentId,
          repository: "Jones-Systems/Jones-Code",
          committedSource: "f".repeat(40),
          committedTree: "c".repeat(40),
        });
        yield* restarted.follow;
        const laterOperationId = "33333333-3333-4333-8333-000000000001";
        expect(stage).toHaveBeenCalledTimes(1);
        expect(stage).toHaveBeenCalledWith({
          operationId: laterOperationId,
          targetSource: "f".repeat(40),
        });
        expect(f.install).toHaveBeenCalledTimes(1);
        expect(f.install).toHaveBeenCalledWith(
          expect.objectContaining({
            operationId: laterOperationId,
            environmentId,
            currentVersion: "old-version",
            stagedHandle: "staged-handle",
            expectedInstalledSource: input.expectedInstalledSource,
            targetSource: "f".repeat(40),
          }),
        );
        expect(f.operations.get(laterOperationId)).toMatchObject({
          phase: "pending",
          input: { ...input, operationId: laterOperationId, targetSource: "f".repeat(40) },
        });
        expect(f.operations.has(input.operationId)).toBe(false);
        expect(f.follower()?.operation?.operationId).toBe(laterOperationId);
        expect(f.follower()?.directive).toEqual(savedDirective);
        yield* restarted.follow;
        expect(stage).toHaveBeenCalledTimes(1);
        expect(f.install).toHaveBeenCalledTimes(1);
      }),
  );
  it.effect("refuses a directive while native acceptance is uncertain", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      f.setFollower({
        schema: 1,
        leader: null,
        operation: {
          operationId: input.operationId,
          targetSource: input.targetSource,
          expectedInstalledSource: input.expectedInstalledSource,
        },
        lastAutomaticActivationAt: null,
      });
      f.operations.set(input.operationId, {
        input,
        currentVersion: "old-version",
        continueRunningThreads: false,
        phase: "reconciling",
      });
      expect((yield* f.service.planDirective(directive).pipe(Effect.flip)).reason).toBe("conflict");
      expect(f.follower()?.directive).toBeUndefined();
    }),
  );
});

describe("fleet follower and inherited interrupts", () => {
  it.effect("ends an interrupted pass normally, shows it and recovers on the next", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.service.enroll({ enrollment, expectedEnrollmentId: null });
      yield* f.service.follow;
      const before = (yield* f.service.status()).follower;
      let interrupts = 1;
      const refreshPolicy = Effect.suspend(() =>
        interrupts-- > 0 ? Effect.interrupt : Effect.void,
      );
      Object.assign(f.updates, { refreshPolicy });
      yield* f.service.follow;
      expect((yield* f.service.status()).follower).toMatchObject({
        state: "unavailable",
        reason: "The update check stopped unexpectedly. It will run again.",
      });
      yield* f.service.follow;
      expect((yield* f.service.status()).follower).toEqual(before);
    }),
  );

  it.effect("stops a pass that is being shut down", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const entered = yield* Deferred.make<void>();
      vi.spyOn(f.updates, "state").mockReturnValue(
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
      );
      const following = yield* f.service.follow.pipe(Effect.forever, Effect.forkScoped);
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(following);
      expect(following.pollUnsafe()?._tag).toBe("Failure");
    }),
  );

  it.effect(
    "keeps tracking client quiet signals after background changes inherit an interrupt, until shutdown",
    () =>
      Effect.gen(function* () {
        const baseTime = Date.parse("2026-12-20T12:00:00.000Z");
        yield* TestClock.setTime(baseTime);
        const makeSnapshot = (interactedAtMs?: number): BackgroundPolicySnapshot => ({
          hostPower: {
            source: "unknown",
            idle: "unknown",
            idleSeconds: null,
            locked: "unknown",
            suspended: false,
            onBattery: "false",
            lowPowerMode: "false",
            thermalState: "unknown",
            stale: false,
            updatedAt: DateTime.makeUnsafe(baseTime),
          },
          leases:
            interactedAtMs === undefined
              ? []
              : [
                  {
                    sessionId: AuthSessionId.make("quiet-session"),
                    rpcClientId: RpcClientId.make(1),
                    clientId: ClientActivityClientId.make("quiet-client"),
                    clientKind: "web",
                    visible: true,
                    focused: true,
                    recentlyInteracted: true,
                    scopes: [],
                    updatedAt: DateTime.makeUnsafe(interactedAtMs),
                    expiresAt: DateTime.makeUnsafe(interactedAtMs + 10_000),
                  },
                ],
          activeForegroundLeaseCount: interactedAtMs === undefined ? 0 : 1,
          activeScopeKeys: [],
          shouldRunOpportunisticWork: true,
          updatedAt: DateTime.makeUnsafe(interactedAtMs ?? baseTime),
        });

        let latest = makeSnapshot(baseTime + 1_000);
        let subscriptions = 0;
        let activeSubscriptions = 0;
        const updates = yield* PubSub.unbounded<BackgroundPolicySnapshot>();
        const interruptStream = yield* Queue.unbounded<void>();
        const scope = yield* Scope.make();
        const signals = yield* makeFleetQuietSignals.pipe(
          Scope.provide(scope),
          Effect.provide(
            Layer.mergeAll(
              Sqlite.layerMemory,
              Layer.mock(BackgroundPolicy)({
                snapshot: Effect.succeed(makeSnapshot()),
                subscribe: Effect.acquireRelease(
                  PubSub.subscribe(updates).pipe(
                    Effect.map((sub) => {
                      subscriptions++;
                      activeSubscriptions++;
                      return {
                        latest,
                        changes: Stream.merge(
                          Stream.fromSubscription(sub),
                          Stream.fromEffect(
                            Queue.take(interruptStream).pipe(Effect.andThen(Effect.interrupt)),
                          ),
                        ),
                      };
                    }),
                  ),
                  () => Effect.sync(() => (activeSubscriptions -= 1)),
                ),
              }),
              Layer.mock(TerminalManager)({
                subscribeMetadata: () => Effect.succeed(() => undefined),
                lastActivityAt: Effect.succeed(null),
              }),
            ),
          ),
        );

        // Initial subscribe + note(latest) applies immediately at startup.
        expect(subscriptions).toBe(1);
        expect(activeSubscriptions).toBe(1);
        expect(yield* signals.lastInputAt).toBe(baseTime + 1_000);

        // Inherited interrupt on the changes stream releases the initial subscription and recovers via re-subscribe + note(latest).
        yield* Queue.offer(interruptStream, undefined);
        yield* TestClock.adjust("10 millis");
        expect(activeSubscriptions).toBe(0);
        latest = makeSnapshot(baseTime + 5_000);
        yield* TestClock.adjust("1 second");
        expect(subscriptions).toBe(2);
        expect(activeSubscriptions).toBe(1);
        expect(yield* signals.lastInputAt).toBe(baseTime + 5_000);

        // Live updates continue flowing after restart.
        yield* PubSub.publish(updates, makeSnapshot(baseTime + 9_000));
        yield* TestClock.adjust("10 millis");
        expect(yield* signals.lastInputAt).toBe(baseTime + 9_000);

        // Scope shutdown stops cleanly and releases the active subscription.
        yield* Scope.close(scope, Exit.void);
        expect(activeSubscriptions).toBe(0);
        yield* PubSub.publish(updates, makeSnapshot(baseTime + 20_000));
        yield* TestClock.adjust("10 minutes");
        expect(subscriptions).toBe(2);
        expect(activeSubscriptions).toBe(0);
        expect(yield* signals.lastInputAt).toBe(baseTime + 9_000);
      }),
  );
});
