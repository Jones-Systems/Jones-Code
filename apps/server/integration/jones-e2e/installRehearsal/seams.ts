// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/run-effect-inside-effect -- Test-owned homes and synthetic launcher state; each trace phase runs its own effect to time it.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { JonesUpdateState } from "@t3tools/contracts/jones/jonesUpdates";
import type { DesktopUpdateStatusReport } from "@t3tools/contracts/resourceTelemetry";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as SelfUpdate from "../../../src/cloud/selfUpdate.ts";
import * as Launcher from "../../../src/cloud/serviceLauncherClient.ts";
import * as ServerConfig from "../../../src/config.ts";
import {
  listStageReservations,
  reserveStageStorage,
} from "../../../src/jones/cloud/stageStorage.ts";
import { withQualifiedRuntimeLock } from "../../../src/jones/cloud/qualifiedRuntime.ts";
import type { StagedQualifiedRuntime } from "../../../src/jones/cloud/qualifiedRuntime.ts";
import { preparationJobsDirectory } from "../../../src/jones/updates/preparation/protocol.ts";
import {
  BASELINE,
  makePreparationHome,
  stageFixtureRuntime,
  type PreparationHome,
} from "../../../src/jones/updates/preparation/Preparation.testkit.ts";
import { sweepPreparationLeftovers } from "../../../src/jones/updates/preparation/sweep.ts";
import * as JonesUpdates from "../../../src/jones/updates/service.ts";
import {
  retainStagedSelection,
  selectionPath,
} from "../../../src/jones/updates/stagedSelection.ts";
import * as UpdateAdmissionFence from "../../../src/jones/updates/UpdateAdmissionFence.ts";
import {
  markOptedInProviderSessionsForContinuation,
  markRunningProviderSessionsForContinuation,
} from "../../../src/orchestration-v2/ServerUpdateContinuation.ts";
import {
  continuationLayerWith,
  seedRunningThread,
} from "../../../src/orchestration-v2/ServerUpdateContinuation.testkit.ts";
import * as Sqlite from "../../../src/persistence/Sqlite.ts";
import * as DesktopReceiver from "../../../src/resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as Startup from "../../../src/serverRuntimeStartup.ts";
import { directoryBytes } from "./rehearsal.ts";
import { RehearsalStepError, type TraceRecorder } from "./trace.ts";

const check = (condition: boolean, message: string, operationId?: string) => {
  if (!condition) throw new RehearsalStepError(message, operationId);
};

// Continuation preparation on a real on-disk WAL database through the real EventSink.

interface MarkerRow {
  readonly thread_id: string;
  readonly status: string;
  readonly continue_without_preference: number;
}

const markerRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<MarkerRow>`SELECT thread_id, status,
      json_extract(payload_json, '$.continueWithoutPreference') AS continue_without_preference
    FROM orchestration_v2_effect_outbox
    WHERE command_id GLOB 'command:server-update-prepare:*'
      AND effect_type = 'provider-runtime.continue'
    ORDER BY thread_id`;
});

export async function activeThreadContinuation(
  trace: TraceRecorder,
  sample: (bytes: number) => void = () => {},
) {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-rehearsal-wal-"));
  const dbPath = NodePath.join(root, "state.sqlite");
  const project = ProjectId.make("project:rehearsal:continuation");
  try {
    const run = <A, E>(effect: Effect.Effect<A, E, never>) => Effect.runPromise(effect);
    const layer = continuationLayerWith(Sqlite.layerFromPath(dbPath)).pipe(
      Layer.provide(NodeServices.layer),
    );
    await trace.phase("seed-active-thread", () =>
      run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const [mode] = yield* sql<{ journal_mode: string }>`PRAGMA journal_mode`;
          check(mode?.journal_mode === "wal", `Expected WAL, found ${mode?.journal_mode}.`);
          yield* seedRunningThread("a-first", project);
        }).pipe(Effect.provide(layer)),
      ),
    );
    await trace.phase(
      "prepare-continuation",
      () =>
        run(
          Effect.gen(function* () {
            const marked = yield* markOptedInProviderSessionsForContinuation;
            const rows = yield* markerRows;
            check(
              marked.length === 1 && rows.length === 1 && rows[0]!.status === "pending",
              // oxlint-disable-next-line effecttsgo/global-json-in-effect -- legacy Jones code serializes plain JSON values
              `Expected one pending continuation marker, found ${JSON.stringify(rows)}.`,
            );
            return rows[0]!.thread_id;
          }).pipe(Effect.provide(layer)),
        ),
      (thread) => ({ detail: thread }),
    );
    await trace.phase("mid-batch-rollback", () =>
      run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const second = yield* seedRunningThread("b-second", project);
          // The second thread's marker fails after the first marker was upgraded in the batch.
          yield* sql.unsafe(`CREATE TEMP TRIGGER rehearsal_fail_second
            BEFORE INSERT ON orchestration_v2_effect_outbox
            WHEN NEW.thread_id = '${second.threadId}'
            BEGIN SELECT RAISE(ABORT, 'rehearsal marker failure'); END`);
          const failure = yield* Effect.flip(markRunningProviderSessionsForContinuation);
          check(
            failure._tag === "EventSinkWriteError",
            `Expected EventSinkWriteError, got ${failure._tag}.`,
          );
          const rows = yield* markerRows;
          check(
            rows.length === 1 && rows[0]!.continue_without_preference === 0,
            // oxlint-disable-next-line effecttsgo/global-json-in-effect -- legacy Jones code serializes plain JSON values
            `The failed batch did not roll back: ${JSON.stringify(rows)}.`,
          );
          yield* sql.unsafe("DROP TRIGGER rehearsal_fail_second");
          const marked = yield* markRunningProviderSessionsForContinuation;
          const after = yield* markerRows;
          check(
            marked.length === 2 &&
              after.length === 2 &&
              after.every(
                (row) => row.status === "pending" && row.continue_without_preference === 1,
              ),
            // oxlint-disable-next-line effecttsgo/global-json-in-effect -- legacy Jones code serializes plain JSON values
            `The retried batch did not mark both threads: ${JSON.stringify(after)}.`,
          );
        }).pipe(Effect.provide(layer)),
      ),
    );
    await trace.phase(
      "database-footprint",
      async () => {
        let bytes = 0;
        for (const name of await NodeFSP.readdir(root))
          bytes += (await NodeFSP.stat(NodePath.join(root, name))).size;
        // A fresh fully migrated database sits a little above 4 MiB; the margin catches a
        // continuation pass that rewrites or duplicates rows, not new schema pages.
        check(bytes <= 4.5 * 1024 * 1024, `The WAL database grew to ${bytes} bytes.`);
        sample(bytes);
        return bytes;
      },
      (bytes) => ({ detail: `${Math.ceil(bytes / 1024)} KiB` }),
    );
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

// The desktop-backed updater releases its Install latch after a refusal.

const DESKTOP_STATE: JonesUpdateState = {
  source: "jones-actions",
  channel: "jones-main",
  phase: "staged",
  environmentId: EnvironmentId.make("rehearsal-laptop"),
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

const desktopReport = (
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
    currentVersion: DESKTOP_STATE.currentVersion!,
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

/**
 * The real desktop-mode `JonesUpdates` layer behind a synthetic desktop helper that keeps one
 * preparation and refuses commits that do not name it, as the desktop controller does.
 */
export async function prepareRefusalReleasesLatch(trace: TraceRecorder) {
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "jones-rehearsal-latch-" });
      const config = yield* ServerConfig.ServerConfig.pipe(
        Effect.provide(ServerConfig.layerTest(baseDir, baseDir)),
      );
      const pushed = yield* PubSub.unbounded<DesktopUpdateStatusReport>();
      let ready: { readonly requestId: string; readonly preparedRequestId?: string } | undefined;
      let prepared: string | undefined;
      const committed: string[] = [];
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
          markOptedInProviderSessionsForContinuation: Effect.succeed([]),
          clearProviderSessionContinuationMarkers: () => Effect.void,
        }),
        Layer.mock(DesktopReceiver.DesktopTelemetryReceiver)({
          desktopUpdates: Effect.sync(() => ({
            latest: Option.some(desktopReport(DESKTOP_STATE, {})),
            changes: Stream.merge(
              Stream.suspend(() =>
                ready === undefined
                  ? Stream.empty
                  : Stream.make(
                      desktopReport(DESKTOP_STATE, { ...ready, outcome: "ready-to-install" }),
                    ),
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
          commitDesktopUpdate: (id) =>
            Effect.suspend(() => {
              if (prepared !== id)
                return PubSub.publish(
                  pushed,
                  desktopReport(DESKTOP_STATE, { requestId: id, outcome: "failed" }),
                ).pipe(Effect.asVoid);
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
        const settle = Effect.forEach([1, 2, 3, 4, 5], () => Effect.yieldNow, { discard: true });
        yield* settle;
        const input = {
          environmentId: DESKTOP_STATE.environmentId!,
          currentVersion: DESKTOP_STATE.currentVersion!,
          stagedHandle: DESKTOP_STATE.stagedHandle!,
          continueRunningThreads: true,
        };
        const phase = <A>(name: string, work: Effect.Effect<A>) =>
          Effect.promise(() => trace.phase(name, () => Effect.runPromise(work)));
        yield* phase(
          "first-install-commits",
          Effect.gen(function* () {
            const first = yield* updates.install(input);
            check(
              first.phase === "installing" && committed.length === 1,
              "Install did not commit.",
            );
            const held = yield* updates.install(input);
            check(
              held.message === "A native installation is already reserved." &&
                committed.length === 1,
              `A concurrent Install was not held: ${held.message}.`,
            );
          }),
        );
        yield* phase(
          "desktop-refusal-releases-latch",
          Effect.gen(function* () {
            prepared = undefined; // The refusal discards the desktop's preparation.
            yield* PubSub.publish(
              pushed,
              desktopReport(
                { ...DESKTOP_STATE, phase: "staged" },
                { requestId: committed[0]!, outcome: "failed" },
              ),
            );
            yield* settle;
            const state = yield* updates.state(-1);
            check(state?.phase === "staged", `The refused install stayed ${state?.phase}.`);
          }),
        );
        yield* phase(
          "retry-commits-fresh-request",
          Effect.gen(function* () {
            const retried = yield* updates.install(input);
            check(
              retried.phase === "installing" &&
                committed.length === 2 &&
                committed[1] !== committed[0],
              `The retry did not commit a fresh request: ${retried.phase} ${retried.message ?? ""}.`,
            );
          }),
        );
      }).pipe(Effect.provide(JonesUpdates.layer.pipe(Layer.provide(dependencies))));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
}

// Repeated failed trials must not exhaust the two server stage slots.

const writeFile = async (path: string, content = "rehearsal") => {
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true, mode: 0o700 });
  await NodeFSP.writeFile(path, content, { mode: 0o600 });
};

async function reserveSlot(home: PreparationHome, handle: string, version: string) {
  const scratch = NodePath.join(preparationJobsDirectory(home.base), handle);
  await NodeFSP.mkdir(scratch, { recursive: true, mode: 0o700 });
  await writeFile(
    NodePath.join(home.base, "runtime", "jones-preparation", "lifecycle", `${handle}.json`),
    JSON.stringify({
      schema: 1,
      jobId: handle,
      kind: "stage",
      state: "released",
      worker: { pid: 54321, processGroup: 54321 },
    }),
  );
  await withQualifiedRuntimeLock(home.base, "qualified-runtime-lock", () =>
    reserveStageStorage(
      home.base,
      home.cacheRoot,
      1,
      { handle, version, mode: "private" },
      scratch,
    ),
  );
}

/** A private stage the launcher promoted into the shared version cache for a trial. */
async function promotedTrial(
  home: PreparationHome,
  template: StagedQualifiedRuntime,
  version: string,
): Promise<StagedQualifiedRuntime> {
  const stage = {
    ...template,
    stagedHandle: NodeCrypto.randomUUID(),
    receipt: { ...template.receipt, version },
    privateStage: true as const,
  };
  await reserveSlot(home, stage.stagedHandle, version);
  await writeFile(
    NodePath.join(home.base, "runtime", "staged-updates", `${stage.stagedHandle}.json`),
    JSON.stringify(stage),
  );
  await writeFile(NodePath.join(home.base, "runtime", "versions", version, "t3"));
  return stage;
}

const serviceState = (
  home: PreparationHome,
  activeVersion: string,
  update: { fromVersion: string; targetVersion: string; status: string; qualified?: unknown },
) =>
  writeFile(
    NodePath.join(home.base, "runtime", "service-state.json"),
    JSON.stringify({
      protocol: 4,
      activeVersion,
      update: { id: NodeCrypto.randomUUID(), ...update },
    }),
  );

export async function repeatedRollbackSlotBound(
  trace: TraceRecorder,
  sample: (bytes: number) => void = () => {},
) {
  const home = await makePreparationHome();
  try {
    const template = await stageFixtureRuntime(home);
    const sweep = () =>
      sweepPreparationLeftovers({
        baseDir: home.base,
        cacheRoot: home.cacheRoot,
        keepJob: NodeCrypto.randomUUID(),
      });
    let selected: StagedQualifiedRuntime | undefined;
    for (let round = 1; round <= 4; round += 1) {
      const version = `0.0.0-preview.20261002.${110 + round}`;
      await trace.phase(
        `rolled-back-trial-${round}`,
        async () => {
          if (selected !== undefined)
            await NodeFSP.rm(selectionPath(selected.binding), { force: true });
          // The next download must still fit after every earlier rollback.
          const trial = await promotedTrial(home, template, version);
          await serviceState(home, BASELINE, {
            fromVersion: BASELINE,
            targetVersion: version,
            qualified: trial,
            status: "rolled-back",
          });
          await retainStagedSelection(trial);
          selected = trial;
          await sweep();
          const held = await listStageReservations(home.base);
          check(
            held.length === 1 && held[0]!.handle === trial.stagedHandle,
            `Round ${round} kept ${held.length} slot(s): ${held.map((h) => h.version).join(", ")}.`,
          );
          return trial.stagedHandle;
        },
        (handle) => ({ operationId: handle }),
      );
    }
    await trace.phase("rollback-target-protected", async () => {
      await NodeFSP.rm(selectionPath(selected!.binding), { force: true });
      const fixed = "0.0.0-preview.20261002.120";
      // The last failed version became the running build's rollback target after a commit.
      await serviceState(home, fixed, {
        fromVersion: selected!.receipt.version,
        targetVersion: fixed,
        status: "committed",
      });
      await sweep();
      const held = await listStageReservations(home.base);
      check(
        held.some((entry) => entry.handle === selected!.stagedHandle),
        "The committed rollback target's stage was released.",
      );
      await reserveSlot(home, NodeCrypto.randomUUID(), "0.0.0-preview.20261002.121");
      check(
        (await listStageReservations(home.base)).length === 2,
        "A new download did not fit beside the protected rollback target.",
      );
      sample(await directoryBytes(home.root));
    });
  } finally {
    await home.remove();
  }
}
