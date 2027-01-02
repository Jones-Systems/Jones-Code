/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { JonesUpdateState } from "@t3tools/contracts/jones/jonesUpdates";
import type { DesktopUpdateStatusReport } from "@t3tools/contracts/resourceTelemetry";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";
import * as ServerConfig from "../../config.ts";
import * as SelfUpdate from "../../cloud/selfUpdate.ts";
import { EventSinkWriteError } from "../../orchestration-v2/EventSink.ts";
import { CheckoutError } from "../ordinaryCheckout/CheckoutProtocol.ts";
import * as Launcher from "../../cloud/serviceLauncherClient.ts";
import * as Startup from "../../serverRuntimeStartup.ts";
import * as DesktopReceiver from "../../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as JonesUpdates from "./service.ts";
import * as UpdateAdmissionFence from "./UpdateAdmissionFence.ts";
import { prepareNativeContinuationReceipt } from "./nativePreparation.ts";
import { isJonesRuntime } from "./qualification.ts";

// Runtime qualification is controlled independently of quit readiness in these fixtures.
vi.mock("./qualification.ts", () => ({
  isJonesRuntime: vi.fn(() => true),
  isPreviewRuntime: () => false,
}));
vi.mock(import("./nativePreparation.ts"), async (importOriginal) => ({
  ...(await importOriginal()),
  prepareNativeContinuationReceipt: vi.fn(async (input: { prepare: () => Promise<unknown> }) => {
    await input.prepare();
  }),
}));

it.effect("hands desktop installation to its controller before any continuation preparation", () =>
  Effect.gen(function* () {
    vi.mocked(prepareNativeContinuationReceipt).mockClear();
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "jones-desktop-install-" });
    const config = yield* ServerConfig.ServerConfig.pipe(
      Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
    );
    const state: JonesUpdateState = {
      source: "jones-actions",
      channel: "jones-main",
      phase: "staged",
      environmentId: EnvironmentId.make("synthetic-environment"),
      currentVersion: "0.0.0-preview.20261010.1.1",
      stagedHandle: "a".repeat(64),
      capability: { check: true, download: true, install: true },
      provenance: {
        repository: "Jones-Systems/Jones-Code",
        sourceSha: "b".repeat(40),
        sourceTree: "c".repeat(40),
        workflow: ".github/workflows/artifact-desktop-mac.yml",
        runId: 1,
        runAttempt: 1,
        artifactId: 3,
        platform: "darwin",
        architecture: "arm64",
        artifactDigest: `sha256:${"d".repeat(64)}`,
      },
    };
    const report: DesktopUpdateStatusReport = {
      version: 1,
      type: "desktopUpdateStatus",
      state: {
        enabled: true,
        status: "downloaded",
        channel: "latest",
        currentVersion: state.currentVersion!,
        hostArch: "arm64",
        appArch: "arm64",
        runningUnderArm64Translation: false,
        availableVersion: null,
        downloadedVersion: null,
        releaseNotes: [],
        omittedReleaseCount: 0,
        downloadPercent: null,
        checkedAt: null,
        message: null,
        errorContext: null,
        canRetry: false,
        jones: state,
      },
    };
    let requestId = "";
    const committed: string[] = [];
    let preparations = 0;
    const dependencies = Layer.mergeAll(
      ServerConfig.layer({ ...config, mode: "desktop" }),
      UpdateAdmissionFence.layer,
      Layer.succeed(HostProcess.Platform, "darwin"),
      Layer.succeed(HostProcess.Architecture, "arm64"),
      Layer.mock(SelfUpdate.ServerSelfUpdate)({
        update: () => Effect.die("Unexpected server update"),
        commitDesktopUpdate: () => Effect.die("Unexpected legacy desktop update"),
      }),
      Layer.mock(Launcher.ServiceLauncherClient)({
        managed: false,
        protocol: undefined,
        requiresQualifiedTrialGate: false,
      }),
      Layer.mock(Startup.ServerRuntimeStartup)({
        awaitCommandReady: Effect.void,
        enqueueCommand: (effect) => effect,
        markRunningProviderSessionsForContinuation: Effect.die("Unexpected server preparation"),
        markOptedInProviderSessionsForContinuation: Effect.sync(() => {
          preparations += 1;
          return [];
        }),
        clearProviderSessionContinuationMarkers: () => Effect.void,
      }),
      Layer.mock(DesktopReceiver.DesktopTelemetryReceiver)({
        desktopUpdates: Effect.sync(() => ({
          latest: Option.some(report),
          changes: Stream.suspend(() =>
            requestId === ""
              ? Stream.empty
              : Stream.make({
                  ...report,
                  requestId,
                  outcome: "ready-to-install" as const,
                }),
          ),
        })),
        requestDesktopUpdate: (id) =>
          Effect.sync(() => {
            requestId = id;
          }),
        commitDesktopUpdate: (id) =>
          Effect.sync(() => {
            committed.push(id);
          }),
        cancelDesktopUpdate: () => Effect.void,
      }),
    );
    yield* Effect.gen(function* () {
      const updates = yield* JonesUpdates.JonesUpdates;
      const result = yield* updates.install({
        environmentId: state.environmentId!,
        currentVersion: state.currentVersion!,
        stagedHandle: state.stagedHandle!,
        continueRunningThreads: true,
      });
      expect(result.phase).toBe("installing");
      expect(committed).toEqual([requestId]);
      expect(preparations).toBe(0);
      expect(prepareNativeContinuationReceipt).not.toHaveBeenCalled();
      const preparation = {
        environmentId: state.environmentId!,
        currentVersion: state.currentVersion!,
        stagedHandle: state.stagedHandle!,
        transactionId: "e".repeat(64),
      };
      expect(
        (yield* updates.prepareNative({ ...preparation, transactionId: "invalid" })).phase,
      ).toBe("blocked");
      expect(prepareNativeContinuationReceipt).not.toHaveBeenCalled();
      yield* updates.prepareNative(preparation);
      expect(prepareNativeContinuationReceipt).toHaveBeenCalledWith(
        expect.objectContaining({
          handle: state.stagedHandle,
          transactionId: preparation.transactionId,
          environmentId: state.environmentId,
          version: state.currentVersion,
        }),
      );
      expect(preparations).toBe(1);
      // The desktop updater owns its own check and download, so exact selection is refused
      // without issuing another desktop request.
      const requested = requestId;
      const exact = yield* updates.downloadExact({ targetSource: "a".repeat(40) });
      expect(exact.phase).toBe("blocked");
      expect(exact.capability).toMatchObject({ download: false });
      expect(exact.capability.exactSource).toBeUndefined();
      expect(requestId).toBe(requested);
    }).pipe(Effect.provide(JonesUpdates.layer.pipe(Layer.provide(dependencies))));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { gate: "ready", mode: "desktop", qualified: true },
  { gate: "ready", mode: "desktop", qualified: false },
  { gate: "pending", mode: "desktop", qualified: true },
  { gate: "failed", mode: "desktop", qualified: true },
  { gate: "shutdown", mode: "desktop", qualified: true },
  { gate: "mark-failed", mode: "desktop", qualified: true },
  { gate: "ready", mode: "web", qualified: false },
] as const)("prepares quit with $gate gate in $mode mode (qualified $qualified)", (scenario) =>
  Effect.gen(function* () {
    vi.mocked(isJonesRuntime).mockReturnValue(scenario.qualified);
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "jones-quit-prepare-" });
    const config = yield* ServerConfig.ServerConfig.pipe(
      Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
    );
    const gate = yield* Startup.makeCommandGate;
    const error = new Startup.ServerRuntimeStartupError({
      mode: scenario.mode,
      host: null,
      port: 0,
      cause: "synthetic command gate failure",
    });
    if (scenario.gate !== "pending" && scenario.gate !== "failed") {
      yield* gate.signalCommandReady;
    }
    if (scenario.gate === "failed" || scenario.gate === "shutdown") {
      yield* gate.failCommandReady(error);
    }
    let waits = 0;
    let enqueues = 0;
    let marks = 0;
    const dependencies = Layer.mergeAll(
      ServerConfig.layer({ ...config, mode: scenario.mode }),
      UpdateAdmissionFence.layer,
      Layer.succeed(HostProcess.Platform, "darwin"),
      Layer.succeed(HostProcess.Architecture, "arm64"),
      Layer.mock(SelfUpdate.ServerSelfUpdate)({}),
      Layer.mock(Launcher.ServiceLauncherClient)({
        managed: false,
        protocol: undefined,
        requiresQualifiedTrialGate: false,
      }),
      Layer.mock(Startup.ServerRuntimeStartup)({
        awaitCommandReady: Effect.sync(() => {
          waits += 1;
        }).pipe(Effect.andThen(gate.awaitCommandReady)),
        enqueueCommand: (effect) =>
          Effect.sync(() => {
            enqueues += 1;
          }).pipe(Effect.andThen(gate.enqueueCommand(effect))),
        markOptedInProviderSessionsForContinuation: Effect.gen(function* () {
          marks += 1;
          if (scenario.gate === "mark-failed") return yield* error;
          return [ThreadId.make("quit-thread-one"), ThreadId.make("quit-thread-two")];
        }),
      }),
      Layer.mock(DesktopReceiver.DesktopTelemetryReceiver)({
        desktopUpdates: Effect.succeed({ latest: Option.none(), changes: Stream.empty }),
      }),
    );
    yield* Effect.gen(function* () {
      const updates = yield* JonesUpdates.JonesUpdates;
      const result =
        scenario.gate === "pending"
          ? // oxlint-disable-next-line effecttsgo/nested-effect-gen-yield -- legacy Jones control flow keeps its nested generator
            yield* Effect.gen(function* () {
              const fiber = yield* updates.prepareQuit.pipe(Effect.forkChild);
              yield* TestClock.adjust("250 millis");
              return yield* Fiber.join(fiber);
            })
          : yield* updates.prepareQuit;
      const prepared = scenario.mode === "desktop" && scenario.gate === "ready";
      expect(result).toEqual({ prepared, threadCount: prepared ? 2 : 0 });
      expect(waits).toBe(scenario.mode === "desktop" ? 1 : 0);
      expect(enqueues).toBe(
        scenario.mode === "desktop" && ["ready", "shutdown", "mark-failed"].includes(scenario.gate)
          ? 1
          : 0,
      );
      expect(marks).toBe(prepared || scenario.gate === "mark-failed" ? 1 : 0);
      if (scenario.gate === "pending") {
        yield* gate.signalCommandReady;
        yield* Effect.yieldNow;
        expect(marks).toBe(0);
      }
    }).pipe(Effect.provide(JonesUpdates.layer.pipe(Layer.provide(dependencies))));
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        vi.mocked(isJonesRuntime).mockReturnValue(true);
      }),
    ),
    Effect.scoped,
    Effect.provide(NodeServices.layer),
  ),
);

/** A desktop-hosted backend with a controllable report stream and commit channel. */
const withDesktopInstall = <A, E>(
  options: {
    readonly failCommits?: number;
    readonly markOptedIn?: Startup.ServerRuntimeStartup["Service"]["markOptedInProviderSessionsForContinuation"];
  },
  body: (fixture: {
    readonly updates: JonesUpdates.JonesUpdates["Service"];
    readonly input: {
      readonly environmentId: EnvironmentId;
      readonly currentVersion: string;
      readonly stagedHandle: string;
      readonly continueRunningThreads: boolean;
    };
    readonly committed: string[];
    /** The options of each commit that was sent. */
    readonly commitOptions: unknown[];
    readonly fence: UpdateAdmissionFence.UpdateAdmissionFence["Service"];
    /** Commits the desktop refused because they did not name its pending preparation. */
    readonly refused: string[];
    readonly commitAttempts: () => number;
    /** Publishes the desktop's report for a request, as its remote update controller does. */
    readonly report: (
      requestId: string | undefined,
      phase: JonesUpdateState["phase"],
      outcome?: "failed",
    ) => Effect.Effect<void>;
    readonly settle: Effect.Effect<void>;
  }) => Effect.Effect<A, E, never>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "jones-desktop-latch-" });
    const config = yield* ServerConfig.ServerConfig.pipe(
      Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
    );
    const state: JonesUpdateState = {
      source: "jones-actions",
      channel: "jones-main",
      phase: "staged",
      environmentId: EnvironmentId.make("synthetic-environment"),
      currentVersion: "0.0.0-preview.20261010.1.1",
      stagedHandle: "a".repeat(64),
      capability: { check: true, download: true, install: true },
      provenance: {
        repository: "Jones-Systems/Jones-Code",
        sourceSha: "b".repeat(40),
        sourceTree: "c".repeat(40),
        workflow: ".github/workflows/artifact-desktop-mac.yml",
        runId: 1,
        runAttempt: 1,
        artifactId: 3,
        platform: "darwin",
        architecture: "arm64",
        artifactDigest: `sha256:${"d".repeat(64)}`,
      },
    };
    const reportOf = (
      jones: JonesUpdateState,
      extra: { readonly requestId?: string; readonly outcome?: "failed" | "ready-to-install" },
    ): DesktopUpdateStatusReport => ({
      version: 1,
      type: "desktopUpdateStatus",
      ...extra,
      state: {
        enabled: true,
        status: "downloaded",
        channel: "latest",
        currentVersion: state.currentVersion!,
        hostArch: "arm64",
        appArch: "arm64",
        runningUnderArm64Translation: false,
        availableVersion: null,
        downloadedVersion: null,
        releaseNotes: [],
        omittedReleaseCount: 0,
        downloadPercent: null,
        checkedAt: null,
        message: null,
        errorContext: null,
        canRetry: false,
        jones,
      },
    });
    const pushed = yield* PubSub.unbounded<DesktopUpdateStatusReport>();
    // The desktop holds one preparation; a matching retry is answered with that preparation's ID
    // and only that ID can be committed.
    let ready: { readonly requestId: string; readonly preparedRequestId?: string } | undefined;
    let prepared: string | undefined;
    let remainingFailures = options.failCommits ?? 0;
    let attempts = 0;
    const committed: string[] = [];
    const refused: string[] = [];
    const commitOptions: unknown[] = [];
    const fence = yield* UpdateAdmissionFence.make;
    const dependencies = Layer.mergeAll(
      ServerConfig.layer({ ...config, mode: "desktop" }),
      Layer.succeed(UpdateAdmissionFence.UpdateAdmissionFence, fence),
      Layer.succeed(HostProcess.Platform, "darwin"),
      Layer.succeed(HostProcess.Architecture, "arm64"),
      Layer.mock(SelfUpdate.ServerSelfUpdate)({
        update: () => Effect.die("Unexpected server update"),
        commitDesktopUpdate: () => Effect.die("Unexpected legacy desktop update"),
      }),
      Layer.mock(Launcher.ServiceLauncherClient)({
        managed: false,
        protocol: undefined,
        requiresQualifiedTrialGate: false,
      }),
      Layer.mock(Startup.ServerRuntimeStartup)({
        awaitCommandReady: Effect.void,
        enqueueCommand: (effect) => effect,
        markRunningProviderSessionsForContinuation: Effect.die("Unexpected server preparation"),
        markOptedInProviderSessionsForContinuation: options.markOptedIn ?? Effect.succeed([]),
        clearProviderSessionContinuationMarkers: () => Effect.void,
      }),
      Layer.mock(DesktopReceiver.DesktopTelemetryReceiver)({
        desktopUpdates: Effect.sync(() => ({
          latest: Option.some(reportOf(state, {})),
          changes: Stream.merge(
            Stream.suspend(() =>
              ready === undefined
                ? Stream.empty
                : Stream.make(reportOf(state, { ...ready, outcome: "ready-to-install" })),
            ),
            Stream.fromPubSub(pushed),
          ),
        })),
        requestDesktopUpdate: (id) =>
          Effect.sync(() => {
            ready =
              prepared === undefined
                ? { requestId: id }
                : { requestId: id, preparedRequestId: prepared };
            prepared ??= id;
          }),
        commitDesktopUpdate: (id, commit) =>
          Effect.suspend(() => {
            attempts += 1;
            commitOptions.push(commit);
            if (remainingFailures > 0) {
              remainingFailures -= 1;
              return Effect.fail(
                new DesktopReceiver.DesktopTelemetryControlFailed({
                  fd: 3,
                  operation: "commitDesktopUpdate",
                  cause: "synthetic send failure",
                }),
              );
            }
            if (prepared !== id) {
              refused.push(id);
              return PubSub.publish(
                pushed,
                reportOf(state, { requestId: id, outcome: "failed" }),
              ).pipe(Effect.asVoid);
            }
            committed.push(id);
            return Effect.void;
          }),
        cancelDesktopUpdate: (id) =>
          Effect.sync(() => {
            if (prepared === id) prepared = undefined;
          }),
      }),
    );
    yield* Effect.gen(function* () {
      const updates = yield* JonesUpdates.JonesUpdates;
      // Let the backend's report follower subscribe before any report is published.
      const settle = Effect.forEach([1, 2, 3, 4, 5], () => Effect.yieldNow, { discard: true });
      yield* settle;
      return yield* body({
        updates,
        input: {
          environmentId: state.environmentId!,
          currentVersion: state.currentVersion!,
          stagedHandle: state.stagedHandle!,
          continueRunningThreads: true,
        },
        committed,
        commitOptions,
        fence,
        refused,
        commitAttempts: () => attempts,
        report: (id, phase, outcome) => {
          // A refusal after commit discards the desktop's preparation.
          if (outcome === "failed" && id === prepared) prepared = undefined;
          return PubSub.publish(
            pushed,
            reportOf(
              { ...state, phase },
              { ...(id === undefined ? {} : { requestId: id }), ...(outcome ? { outcome } : {}) },
            ),
          ).pipe(Effect.andThen(settle));
        },
        settle,
      });
    }).pipe(Effect.provide(JonesUpdates.layer.pipe(Layer.provide(dependencies))));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("releases the install reservation when the desktop refuses a committed request", () =>
  withDesktopInstall({}, ({ updates, input, committed, report }) =>
    Effect.gen(function* () {
      expect((yield* updates.install(input)).phase).toBe("installing");
      expect(committed).toHaveLength(1);
      // While the commit is outstanding a second Install stays refused.
      const reserved = yield* updates.install(input);
      expect(reserved.message).toBe("A native installation is already reserved.");
      expect(committed).toHaveLength(1);

      // The desktop refuses after commit (for example its updater was busy) and stays running.
      yield* report(committed[0], "staged", "failed");
      expect((yield* updates.state(-1))?.phase).toBe("staged");

      const retried = yield* updates.install(input);
      expect(retried.phase).toBe("installing");
      expect(committed).toHaveLength(2);
      expect(committed[1]).not.toBe(committed[0]);
    }),
  ),
);

it.effect(
  "keeps the reservation for an unrelated failure and releases it when the phase leaves installing",
  () =>
    withDesktopInstall({}, ({ updates, input, committed, report }) =>
      Effect.gen(function* () {
        yield* updates.install(input);
        yield* report("another-request", "installing", "failed");
        expect((yield* updates.install(input)).message).toBe(
          "A native installation is already reserved.",
        );
        expect(committed).toHaveLength(1);
        // A desktop report without an outcome that shows it is no longer installing also releases.
        yield* report(undefined, "staged");
        expect((yield* updates.install(input)).phase).toBe("installing");
        expect(committed).toHaveLength(2);
      }),
    ),
);

it.effect("resets the reservation and phase when the commit cannot be sent", () =>
  withDesktopInstall({ failCommits: 1 }, ({ updates, input, committed, refused, commitAttempts }) =>
    Effect.gen(function* () {
      const failed = yield* updates.install(input);
      expect(failed.phase).toBe("blocked");
      expect(failed.message).toContain("did not accept the installation");
      expect(commitAttempts()).toBe(1);
      expect((yield* updates.state(-1))?.phase).toBe("staged");

      const retried = yield* updates.install(input);
      expect(retried.phase).toBe("installing");
      expect(commitAttempts()).toBe(2);
      // The retry commits the preparation the desktop still holds, so the desktop accepts it.
      expect(committed).toHaveLength(1);
      expect(refused).toEqual([]);
    }),
  ),
);

it.effect("marks an unattended install for the desktop and keeps new work out until it ends", () =>
  withDesktopInstall({}, ({ updates, input, committed, commitOptions, fence, report, settle }) =>
    Effect.gen(function* () {
      const ended: string[] = [];
      const install = updates.desktopUnattended!.install(input, {
        finalCheck: Effect.undefined,
        beginAttempt: Effect.succeed(true),
        onEnded: (reason) =>
          Effect.sync(() => {
            ended.push(reason);
          }),
      });
      // Without an event sink behind the fence, new work could start unseen.
      expect(yield* install).toMatchObject({ code: "admission-unavailable" });
      expect(committed).toEqual([]);
      expect((yield* updates.state(-1))?.phase).toBe("staged");

      yield* fence.attach;
      expect(yield* install).toBeUndefined();
      expect(commitOptions).toEqual([{ unattended: true }]);
      expect(yield* fence.isOpen).toBe(false);
      yield* settle;
      yield* report(committed[0], "staged", "failed");
      yield* settle;
      expect(ended).toHaveLength(1);
      expect(yield* fence.isOpen).toBe(true);

      // An install someone confirmed is not marked.
      yield* updates.install(input);
      expect(commitOptions).toEqual([{ unattended: true }, undefined]);
    }),
  ),
);

it.effect("logs only a sanitized cause when dispatched native preparation fails", () => {
  const logs: Array<{ readonly logLevel: string; readonly message: unknown }> = [];
  const logger = Logger.make(({ logLevel, message }) => {
    logs.push({ logLevel, message });
  });
  // The shape a raw transaction around EventSink writes produced after dispatch.
  const failure = new Startup.ServerRuntimeStartupError({
    mode: "desktop",
    host: null,
    port: 0,
    cause: new EventSinkWriteError({
      eventCount: 0,
      cause: new CheckoutError({ reason: "unavailable" }),
    }),
  });
  return withDesktopInstall({ markOptedIn: Effect.fail(failure) }, ({ updates, input }) =>
    Effect.gen(function* () {
      vi.mocked(prepareNativeContinuationReceipt).mockClear();
      const transactionId = "e".repeat(64);
      const reason =
        "Native preparation was dispatched but did not complete; its effects need reconciliation.";

      const result = yield* updates.prepareNative({
        environmentId: input.environmentId,
        currentVersion: input.currentVersion,
        stagedHandle: input.stagedHandle,
        transactionId,
      });

      expect(prepareNativeContinuationReceipt).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ phase: "blocked", message: reason });
      expect(logs).toEqual([
        {
          logLevel: "Warn",
          message: [
            reason,
            {
              transactionId,
              failure: [
                "ServerSelfUpdateError",
                "ServerRuntimeStartupError",
                "EventSinkWriteError",
                "CheckoutError(unavailable)",
              ],
            },
          ],
        },
      ]);
    }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false }))),
  );
});
