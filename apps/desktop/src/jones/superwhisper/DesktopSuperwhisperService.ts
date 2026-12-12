// oxlint-disable effecttsgo/node-builtin-import -- Native watchers and recording identities require Node filesystem metadata.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  getSuperwhisperTargetKey,
  type SuperwhisperAckDeliveryRequest,
  type SuperwhisperAckDeliveryResult,
  type SuperwhisperArmRequest,
  type SuperwhisperArmStatus,
  type SuperwhisperCancelRequest,
  type SuperwhisperCancelResult,
  type SuperwhisperDeliveryPayload,
  type SuperwhisperRootResolution,
  type SuperwhisperSetRootOverrideRequest,
  type SuperwhisperStatus,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import {
  assessRecording,
  readPathStats,
  readRecordingFiles,
  sameFile,
  trimmedString,
} from "./metaParser.ts";
import { readSuperwhisperModeHints, resolveSuperwhisperRoot } from "./rootResolver.ts";

export class DesktopSuperwhisperService extends Context.Service<
  DesktopSuperwhisperService,
  {
    readonly getStatus: Effect.Effect<SuperwhisperStatus>;
    readonly arm: (input: SuperwhisperArmRequest) => Effect.Effect<SuperwhisperArmStatus>;
    readonly cancel: (input: SuperwhisperCancelRequest) => Effect.Effect<SuperwhisperCancelResult>;
    readonly listActiveArms: Effect.Effect<ReadonlyArray<SuperwhisperArmStatus>>;
    readonly listPendingDeliveries: Effect.Effect<ReadonlyArray<SuperwhisperDeliveryPayload>>;
    readonly acknowledgeDelivery: (
      input: SuperwhisperAckDeliveryRequest,
    ) => Effect.Effect<SuperwhisperAckDeliveryResult>;
    readonly setRootOverride: (
      input: SuperwhisperSetRootOverrideRequest,
    ) => Effect.Effect<SuperwhisperRootResolution, DesktopAppSettings.DesktopSettingsWriteError>;
    readonly scanNow: Effect.Effect<void>;
  }
>()("@t3tools/desktop/jones/superwhisper/DesktopSuperwhisperService") {}

interface ServiceOptions {
  readonly platform: string;
  readonly homeDir: string;
  readonly nowMonotonicMs?: () => number;
  readonly nowWallIso?: () => string;
  readonly pollIntervalMs?: number;
  readonly stabilityMs?: number;
  readonly armStartTimeoutMs?: number;
  readonly boundStallTimeoutMs?: number;
  readonly boundHardTimeoutMs?: number;
  readonly recentIncompleteWindowMs?: number;
  readonly watcherFactory?: (dir: string, onChange: () => void) => { close(): void };
}

interface RecordingRoot {
  readonly dir: string;
  readonly stats: NodeFS.Stats;
}
interface RecordingFolder {
  readonly id: string;
  readonly stats: NodeFS.Stats;
  readonly files: Awaited<ReturnType<typeof readRecordingFiles>>;
}
interface BaselineFolder {
  readonly stats: NodeFS.Stats;
  readonly wavSize: number;
  readonly metaSha256: string | null;
  readonly incomplete: boolean;
}
interface Binding {
  readonly id: string;
  readonly stats: NodeFS.Stats;
  readonly boundAtMs: number;
  lastProgressAtMs: number;
  lastMetaSha256: string | null;
  lastWavFingerprint: string;
  stability: { readonly fingerprint: string; readonly sinceMs: number } | null;
}
interface Arm {
  status: SuperwhisperArmStatus;
  readonly root: RecordingRoot;
  readonly modeHints: ReadonlyMap<string, boolean>;
  readonly armedAtMs: number;
  readonly baseline: Map<string, BaselineFolder | null>;
  binding: Binding | null;
}

const ROOT_UNAVAILABLE = "The Superwhisper recordings folder became unavailable.";

function folderKey(stats: NodeFS.Stats): string {
  return `${stats.dev}:${stats.ino}:${stats.birthtimeMs}`;
}

function wavFingerprint(wavStats: RecordingFolder["files"]["wavStats"]): string {
  return `${wavStats?.size ?? -1}|${wavStats?.mtimeMs ?? -1}|${wavStats?.ino ?? -1}`;
}

async function readDirectory(root: RecordingRoot) {
  const current = await readPathStats(root.dir);
  if (current.kind !== "ready") return current.kind === "invalid" ? "transient" : current.kind;
  return current.stats.isDirectory() && sameFile(root.stats, current.stats) ? "ready" : "invalid";
}

async function listFolders(root: RecordingRoot): Promise<string[] | null> {
  if ((await readDirectory(root)) !== "ready") return null;
  try {
    const entries = await NodeFSP.readdir(root.dir, { withFileTypes: true });
    return entries
      .filter(
        (entry) =>
          entry.isDirectory() &&
          entry.name.trim() === entry.name &&
          entry.name.length > 0 &&
          entry.name.length <= 256,
      )
      .map((entry) => entry.name)
      .sort();
  } catch {
    return null;
  }
}

type FolderObservation =
  | { readonly kind: "ready"; readonly folder: RecordingFolder }
  | { readonly kind: "missing" | "invalid" | "transient" };

async function observeFolder(
  root: RecordingRoot,
  id: string,
  options?: { readonly boundTo?: NodeFS.Stats; readonly growingFrom?: BaselineFolder },
): Promise<FolderObservation> {
  const rootState = await readDirectory(root);
  if (rootState !== "ready") return { kind: rootState };
  const directory = NodePath.join(root.dir, id);
  const before = await readPathStats(directory);
  if (before.kind !== "ready")
    return { kind: before.kind === "invalid" ? "transient" : before.kind };
  if (
    !before.stats.isDirectory() ||
    (options?.boundTo && !sameFile(before.stats, options.boundTo))
  ) {
    return { kind: "invalid" };
  }
  if (options?.growingFrom) {
    if (!sameFile(before.stats, options.growingFrom.stats)) return { kind: "invalid" };
    const wav = await readPathStats(NodePath.join(directory, "output.wav"));
    if (
      wav.kind !== "ready" ||
      !wav.stats.isFile() ||
      wav.stats.size <= options.growingFrom.wavSize
    ) {
      return { kind: "transient" };
    }
  }
  const files = await readRecordingFiles(directory);
  if (options?.growingFrom && (files.wavStats?.size ?? 0) <= options.growingFrom.wavSize) {
    return { kind: "transient" };
  }
  const after = await readPathStats(directory);
  if (after.kind !== "ready") return { kind: after.kind === "invalid" ? "transient" : after.kind };
  if (!sameFile(before.stats, after.stats)) return { kind: "invalid" };
  const finalRootState = await readDirectory(root);
  if (finalRootState !== "ready") return { kind: finalRootState };
  return { kind: "ready", folder: { id, stats: before.stats, files } };
}

function startWatcher(dir: string, onChange: () => void) {
  const watcher = NodeFS.watch(dir, { persistent: false }, onChange);
  watcher.on("error", () => watcher.close());
  return watcher;
}

function canScan(arm: Arm): boolean {
  return arm.status.state !== "delivering";
}

export const makeDesktopSuperwhisperService = Effect.fn("DesktopSuperwhisperService.make")(
  function* ({
    platform,
    homeDir,
    nowMonotonicMs = () => performance.now(),
    nowWallIso = () => DateTime.formatIso(DateTime.nowUnsafe()),
    pollIntervalMs = 250,
    stabilityMs = 500,
    armStartTimeoutMs = 120_000,
    boundStallTimeoutMs = 120_000,
    boundHardTimeoutMs = 600_000,
    recentIncompleteWindowMs = 20_000,
    watcherFactory = startWatcher,
  }: ServiceOptions) {
    const settings = yield* DesktopAppSettings.DesktopAppSettings;
    const window = yield* DesktopWindow.DesktopWindow;
    const mutex = yield* Semaphore.make(1);
    const scanRequests = yield* Queue.sliding<void>(1);
    const activeArms = new Map<string, Arm>();
    const claimedFolders = new Map<string, string>();
    const pendingDeliveries = new Map<string, SuperwhisperDeliveryPayload>();
    const deliveredKeys = new Set<string>();
    const watchers = new Map<string, { close(): void } | null>();
    let timer: ReturnType<typeof setInterval> | undefined;

    const requestScan = () => {
      Queue.offerUnsafe(scanRequests, undefined);
    };
    const dispatch = window.dispatchSuperwhisperEvent;

    const syncWatchers = () => {
      const desired = new Set([...activeArms.values()].filter(canScan).map((arm) => arm.root.dir));
      for (const [dir, watcher] of watchers) {
        if (desired.has(dir)) continue;
        watcher?.close();
        watchers.delete(dir);
      }
      for (const dir of desired) {
        if (watchers.has(dir)) continue;
        try {
          watchers.set(dir, watcherFactory(dir, requestScan));
        } catch {
          // Polling continues when kqueue cannot watch this directory.
          watchers.set(dir, null);
        }
      }
      if (desired.size > 0 && timer === undefined && pollIntervalMs > 0) {
        // oxlint-disable-next-line effecttsgo/global-timers -- The native watcher fallback must not keep Electron alive.
        timer = setInterval(requestScan, pollIntervalMs);
        timer.unref();
      } else if (desired.size === 0 && timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    };

    const finish = Effect.fn("desktop.superwhisper.finish")(function (
      arm: Arm,
      state: "held" | "expired" | "cancelled" | "delivered",
      reason: string | null = null,
    ) {
      const { armId, boundFolderId, deliveryId } = arm.status;
      activeArms.delete(armId);
      pendingDeliveries.delete(armId);
      if (arm.binding !== null) claimedFolders.delete(folderKey(arm.binding.stats));
      if (deliveryId !== null) deliveredKeys.delete(`${armId}:${boundFolderId}:${deliveryId}`);
      arm.status = { ...arm.status, state, reason };
      syncWatchers();
      return dispatch({ type: "arm-ended", arm: arm.status });
    });

    function bind(arm: Arm, folder: RecordingFolder, now: number) {
      claimedFolders.set(folderKey(folder.stats), arm.status.armId);
      for (const waiting of activeArms.values()) {
        if (waiting.status.state === "armed" && sameFile(waiting.root.stats, arm.root.stats)) {
          // A waiting arm must not take this recording after its claim is released.
          waiting.baseline.set(folder.id, null);
        }
      }
      arm.baseline.clear();
      arm.binding = {
        id: folder.id,
        stats: folder.stats,
        boundAtMs: now,
        lastProgressAtMs: now,
        lastMetaSha256: folder.files.metaSha256,
        lastWavFingerprint: wavFingerprint(folder.files.wavStats),
        stability: null,
      };
      arm.status = {
        ...arm.status,
        state: "bound",
        boundFolderId: folder.id,
        boundAt: nowWallIso(),
        modeName: folder.files.kind === "ready" ? folder.files.metadata.modeName : null,
        languageModelName:
          folder.files.kind === "ready" ? folder.files.metadata.languageModelName : null,
      };
    }

    const scanBound = Effect.fnUntraced(function* (arm: Arm, binding: Binding) {
      const observed = yield* Effect.promise(() =>
        observeFolder(arm.root, binding.id, { boundTo: binding.stats }),
      );
      const now = nowMonotonicMs();
      if (now - binding.boundAtMs >= boundHardTimeoutMs) {
        return yield* finish(
          arm,
          "expired",
          "The Superwhisper recording reached the maximum capture time.",
        );
      }
      if (observed.kind === "missing" || observed.kind === "invalid") {
        return yield* finish(
          arm,
          "held",
          "The bound Superwhisper recording folder disappeared or changed.",
        );
      }

      const previousStatus = arm.status;
      if (observed.kind === "ready") {
        const files = observed.folder.files;
        const wave = wavFingerprint(files.wavStats);
        if (files.wavObserved && wave !== binding.lastWavFingerprint) {
          binding.lastProgressAtMs = now;
          binding.lastWavFingerprint = wave;
        }
        if (files.metaObserved && files.metaSha256 !== binding.lastMetaSha256) {
          binding.lastProgressAtMs = now;
          binding.lastMetaSha256 = files.metaSha256;
        }
        const result = assessRecording(files, {
          modeProfile: arm.status.modeProfile,
          modeHints: arm.modeHints,
        });
        if (result.kind === "ready") {
          const { modeName, languageModelName, duration } = result.metadata;
          if (
            modeName !== arm.status.modeName ||
            languageModelName !== arm.status.languageModelName
          ) {
            arm.status = { ...arm.status, modeName, languageModelName };
          }
          if (result.completion !== null && result.metaSha256 !== null) {
            const current = `${result.metaSha256}|${wave}`;
            if (binding.stability?.fingerprint !== current) {
              binding.stability = { fingerprint: current, sinceMs: now };
              arm.status = { ...arm.status, state: "stabilizing" };
            } else if (now - binding.stability.sinceMs >= stabilityMs) {
              const { armId, target } = arm.status;
              const folderId = binding.id;
              const deliveryId = NodeCrypto.createHash("sha256")
                .update(`${armId}:${folderId}:${result.metaSha256}`)
                .digest("hex")
                .slice(0, 24);
              const key = `${armId}:${folderId}:${deliveryId}`;
              if (deliveredKeys.has(key)) return;
              const durationMs = duration === null ? null : Math.round(duration * 1000);
              const delivery: SuperwhisperDeliveryPayload = {
                armId,
                deliveryId,
                target,
                folderId,
                ...result.completion,
                modeName,
                languageModelName,
                durationMs:
                  durationMs !== null && durationMs >= 0 && Number.isFinite(durationMs)
                    ? durationMs
                    : null,
              };
              deliveredKeys.add(key);
              pendingDeliveries.set(armId, delivery);
              arm.status = { ...arm.status, state: "delivering", deliveryId };
              syncWatchers();
              yield* dispatch({ type: "arm-updated", arm: arm.status });
              return yield* dispatch({ type: "delivery-ready", delivery });
            }
            if (
              previousStatus.state !== arm.status.state ||
              previousStatus.modeName !== modeName ||
              previousStatus.languageModelName !== languageModelName
            ) {
              yield* dispatch({ type: "arm-updated", arm: arm.status });
            }
            return;
          }
        }
      }

      binding.stability = null;
      if (now - binding.lastProgressAtMs >= boundStallTimeoutMs) {
        return yield* finish(
          arm,
          "expired",
          "The bound Superwhisper recording stopped making progress.",
        );
      }
      if (arm.status.state !== "bound") arm.status = { ...arm.status, state: "bound" };
      if (arm.status !== previousStatus) yield* dispatch({ type: "arm-updated", arm: arm.status });
    });

    const scanNow = mutex
      .withPermit(
        Effect.gen(function* () {
          const foldersByRoot = new Map<string, string[] | null>();
          // Map iteration is insertion ordered. Concurrent arm calls take the same mutex.
          for (const arm of activeArms.values()) {
            if (!canScan(arm)) continue;
            if (arm.binding !== null) {
              if (nowMonotonicMs() - arm.binding.boundAtMs >= boundHardTimeoutMs) {
                yield* finish(
                  arm,
                  "expired",
                  "The Superwhisper recording reached the maximum capture time.",
                );
              } else {
                yield* scanBound(arm, arm.binding);
              }
              continue;
            }
            const startExpired = () => nowMonotonicMs() - arm.armedAtMs >= armStartTimeoutMs;
            if (startExpired()) {
              yield* finish(
                arm,
                "expired",
                "No Superwhisper recording started before the arm timed out.",
              );
              continue;
            }

            const key = folderKey(arm.root.stats);
            if (!foldersByRoot.has(key)) {
              foldersByRoot.set(key, yield* Effect.promise(() => listFolders(arm.root)));
            }
            const ids = foldersByRoot.get(key);
            if (!ids) continue;
            const newFolders: RecordingFolder[] = [];
            const growingFolders: RecordingFolder[] = [];
            for (const id of ids) {
              const baseline = arm.baseline.get(id);
              if (baseline === null || baseline?.incomplete === false) continue;
              const observed = yield* Effect.promise(() =>
                observeFolder(
                  arm.root,
                  id,
                  baseline === undefined ? undefined : { growingFrom: baseline },
                ),
              );
              if (observed.kind !== "ready" || !observed.folder.files.hasRecordingFiles) continue;
              if (claimedFolders.has(folderKey(observed.folder.stats))) {
                arm.baseline.set(id, null);
                continue;
              }
              (baseline === undefined ? newFolders : growingFolders).push(observed.folder);
            }
            if (startExpired()) {
              yield* finish(
                arm,
                "expired",
                "No Superwhisper recording started before the arm timed out.",
              );
              continue;
            }
            newFolders.sort((left, right) => left.stats.birthtimeMs - right.stats.birthtimeMs);
            const folder =
              newFolders[0] ?? (growingFolders.length === 1 ? growingFolders[0] : undefined);
            if (folder !== undefined) {
              bind(arm, folder, nowMonotonicMs());
              yield* dispatch({ type: "arm-updated", arm: arm.status });
            }
          }
        }),
      )
      .pipe(Effect.withSpan("desktop.superwhisper.scan"));

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        activeArms.clear();
        claimedFolders.clear();
        pendingDeliveries.clear();
        deliveredKeys.clear();
        syncWatchers();
      }),
    );
    yield* Effect.forever(Queue.take(scanRequests).pipe(Effect.andThen(scanNow))).pipe(
      Effect.forkScoped,
    );

    const resolveRoot = (overrideDir?: string | null) =>
      Effect.promise(() =>
        resolveSuperwhisperRoot({ platform, homeDir, overrideDir: overrideDir ?? null }),
      );
    const getRoot = settings.get.pipe(
      Effect.flatMap((value) => resolveRoot(value.superwhisperRecordingsDir)),
    );
    const listActiveArms = mutex.withPermit(
      Effect.sync(() => [...activeArms.values()].map((arm) => arm.status)),
    );

    // Only the mutex owner can prepare an arm. Cancellation must be able to
    // interrupt the read-only baseline without waiting for that same permit.
    let preparing: {
      status: SuperwhisperArmStatus;
      cancel: Deferred.Deferred<void>;
    } | null = null;

    const prepareArm = Effect.fnUntraced(function* (status: SuperwhisperArmStatus) {
      const resolution = yield* getRoot;
      if (resolution.recordingsDir === null) return resolution.message ?? ROOT_UNAVAILABLE;
      const dir = NodePath.resolve(resolution.recordingsDir);
      const stats = yield* Effect.promise(() => readPathStats(dir));
      if (stats.kind !== "ready" || !stats.stats.isDirectory()) return ROOT_UNAVAILABLE;
      const root = { dir, stats: stats.stats };
      const ids = yield* Effect.promise(() => listFolders(root));
      if (ids === null) return ROOT_UNAVAILABLE;
      const modeHints = yield* Effect.promise(() => readSuperwhisperModeHints(dir));
      const baseline = new Map<string, BaselineFolder | null>();
      const liveFolders: RecordingFolder[] = [];
      const started = Date.parse(status.armedAt);
      const inspect = Effect.fnUntraced(function* (id: string) {
        const observed = yield* Effect.promise(() => observeFolder(root, id));
        if (observed.kind !== "ready" || claimedFolders.has(folderKey(observed.folder.stats))) {
          baseline.set(id, null);
          return;
        }
        const { folder } = observed;
        const result = assessRecording(folder.files, {
          modeProfile: status.modeProfile,
          modeHints,
        });
        const incomplete = result.kind !== "ready" || result.completion === null;
        baseline.set(id, {
          stats: folder.stats,
          wavSize: result.wavStats?.size ?? 0,
          metaSha256: result.metaSha256,
          incomplete,
        });
        const age = started - folder.stats.birthtimeMs;
        if (incomplete && result.hasRecordingFiles && age >= 0 && age <= recentIncompleteWindowMs) {
          liveFolders.push(folder);
        }
      });
      yield* Effect.forEach(ids, inspect, { concurrency: 8, discard: true });
      if ((yield* Effect.promise(() => readDirectory(root))) !== "ready") return ROOT_UNAVAILABLE;
      return {
        root,
        modeHints,
        baseline,
        liveFolder: liveFolders.length === 1 ? liveFolders[0] : undefined,
      };
    });

    const armRecording = Effect.fn("desktop.superwhisper.arm")(
      function* ({ target, modeProfile = "auto" }: SuperwhisperArmRequest) {
        const key = getSuperwhisperTargetKey(target);
        for (const active of activeArms.values()) {
          if (getSuperwhisperTargetKey(active.status.target) === key) return active.status;
        }

        const armedAtMs = nowMonotonicMs();
        const status: SuperwhisperArmStatus = {
          armId: NodeCrypto.randomUUID(),
          target,
          state: "armed",
          modeProfile,
          armedAt: nowWallIso(),
          boundFolderId: null,
          boundAt: null,
          modeName: null,
          languageModelName: null,
          deliveryId: null,
          reason: null,
        };
        const setup = { status, cancel: yield* Deferred.make<void>() };
        preparing = setup;
        const prepared = yield* dispatch({ type: "arm-updated", arm: status }).pipe(
          Effect.andThen(
            Effect.raceFirst(
              prepareArm(status),
              Deferred.await(setup.cancel).pipe(Effect.as(null)),
            ),
          ),
          Effect.timeoutOrElse({
            duration: armStartTimeoutMs,
            orElse: () =>
              Effect.succeed(
                "Superwhisper setup timed out. Check the recordings folder and try again.",
              ),
          }),
          Effect.ensuring(
            Effect.sync(() => {
              preparing = null;
            }),
          ),
        );
        if (setup.status.state === "cancelled" || typeof prepared === "string" || !prepared) {
          const ended: SuperwhisperArmStatus =
            setup.status.state === "cancelled"
              ? setup.status
              : {
                  ...status,
                  state: "held",
                  reason: typeof prepared === "string" ? prepared : ROOT_UNAVAILABLE,
                };
          yield* dispatch({ type: "arm-ended", arm: ended });
          return ended;
        }

        const { root, modeHints, baseline, liveFolder } = prepared;
        const arm: Arm = { status, root, modeHints, armedAtMs, baseline, binding: null };
        activeArms.set(status.armId, arm);
        if (liveFolder) bind(arm, liveFolder, nowMonotonicMs());
        syncWatchers();
        if (liveFolder) yield* dispatch({ type: "arm-updated", arm: arm.status });
        return arm.status;
      },
      (effect) => mutex.withPermit(effect),
    );

    const cancelActive = Effect.fnUntraced(
      function* (armId: string) {
        const arm = activeArms.get(armId);
        if (arm === undefined) return { cancelled: false, arm: null };
        yield* finish(arm, "cancelled");
        return { cancelled: true, arm: arm.status };
      },
      (effect) => mutex.withPermit(effect),
    );

    return DesktopSuperwhisperService.of({
      getStatus: Effect.gen(function* () {
        const root = yield* getRoot;
        return { supported: platform === "darwin", root, activeArms: yield* listActiveArms };
      }),
      arm: armRecording,
      cancel: Effect.fn("desktop.superwhisper.cancel")(function* ({
        armId,
      }: SuperwhisperCancelRequest) {
        const setup = preparing;
        if (setup?.status.armId !== armId) return yield* cancelActive(armId);
        setup.status = { ...setup.status, state: "cancelled" };
        yield* Deferred.succeed(setup.cancel, undefined);
        return { cancelled: true, arm: setup.status };
      }),
      listActiveArms,
      listPendingDeliveries: mutex.withPermit(Effect.sync(() => [...pendingDeliveries.values()])),
      acknowledgeDelivery: Effect.fn("desktop.superwhisper.acknowledgeDelivery")(
        function* ({ armId, deliveryId }: SuperwhisperAckDeliveryRequest) {
          const arm = activeArms.get(armId);
          if (arm === undefined || pendingDeliveries.get(armId)?.deliveryId !== deliveryId) {
            return { acknowledged: false };
          }
          yield* finish(arm, "delivered");
          return { acknowledged: true };
        },
        (effect) => mutex.withPermit(effect),
      ),
      setRootOverride: Effect.fn("desktop.superwhisper.setRootOverride")(
        function* ({ recordingsDir }: SuperwhisperSetRootOverrideRequest) {
          const override = trimmedString(recordingsDir);
          yield* settings.setSuperwhisperRecordingsDir(override);
          return yield* resolveRoot(override);
        },
        (effect) => mutex.withPermit(effect),
      ),
      scanNow,
    });
  },
);

// Effect v4 supplies the layer's scope to Layer.effect, including forked work and finalizers.
export const layer = Layer.effect(
  DesktopSuperwhisperService,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    return yield* makeDesktopSuperwhisperService({
      platform: environment.platform,
      homeDir: environment.homeDirectory,
    });
  }),
);
