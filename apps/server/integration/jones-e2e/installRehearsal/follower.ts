// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Test-owned loopback followers with isolated synthetic homes.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import type { FleetEnrollment } from "@t3tools/contracts/jones/fleet-updates";
import type { JonesUpdateState } from "@t3tools/contracts/jones/jonesUpdates";
import type { JonesActionsCandidate } from "@t3tools/shared/jones/jonesActions";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import * as EnvironmentAuth from "../../../src/auth/EnvironmentAuth.ts";
import * as AuthHttp from "../../../src/auth/http.ts";
import { fleetUpdatesHttpApiLayer } from "../../../src/jones/fleetUpdates/http.ts";
import { FleetUpdates, makeFleetUpdates } from "../../../src/jones/fleetUpdates/service.ts";
import { createFleetHostStore } from "../../../src/jones/fleetUpdates/store.ts";
import { jonesUpdatesHttpApiLayer } from "../../../src/jones/updates/http.ts";
import { JonesUpdater } from "../../../src/jones/updates/JonesUpdater.ts";
import type { OperationReconciliation } from "../../../src/jones/updates/launcherOperation.ts";
import { createOperationLedger } from "../../../src/jones/updates/operations/ledger.ts";
import { createTargetOperations } from "../../../src/jones/updates/operations/operations.ts";
import { createRecoveryPreflights } from "../../../src/jones/updates/operations/recoveryPreflight.ts";
import { adoptPreparedStage } from "../../../src/jones/updates/preparation/rebind.ts";
import type {
  PreparationJoin,
  PreparationSupervisor,
} from "../../../src/jones/updates/preparation/supervisor.ts";
import {
  BASELINE,
  fixtureHost,
  makePreparationHome,
  stageFixtureRuntime,
  VERSION,
  type PreparationHome,
} from "../../../src/jones/updates/preparation/Preparation.testkit.ts";
import { JonesUpdates } from "../../../src/jones/updates/service.ts";
import {
  restoreStagedSelection,
  retainStagedSelection,
} from "../../../src/jones/updates/stagedSelection.ts";
import { JonesSourceRelation } from "../../../src/jones/updates/sourceRelation.ts";
import { FLEET, sourceRelation, type FollowerProfile } from "./fleet.ts";

/** The synthetic launcher journal: what a real launcher would answer about one install. */
interface LauncherRecord {
  readonly operationId: string;
  readonly binding: NonNullable<OperationReconciliation["binding"]>;
  readonly state: "committed" | "rolled-back";
  readonly targetSource: string;
}

export interface FollowerHost {
  readonly profile: FollowerProfile;
  readonly environmentId: EnvironmentId;
  readonly enrollment: FleetEnrollment;
  readonly home: PreparationHome;
  /** The real loopback listener; clients reach it through a fault proxy. */
  readonly directUrl: string;
  /** Installed source as the launcher last recorded it. */
  installed(): Promise<string>;
  /** Records a newer build installed outside any plan, as an out-of-band update would. */
  setInstalled(sourceSha: string): Promise<void>;
  /** Number of native install handoffs this host accepted, across restarts. */
  installCount(): Promise<number>;
  /** Replaces the serving process: services are rebuilt from the same on-disk home. */
  restart(): Promise<void>;
  /** Serves the next Actions check with a different digest for the same artifact. */
  mutateNextDigest(): void;
  services(): { readonly fleet: FleetUpdates["Service"]; readonly updater: JonesUpdater };
  /** One pass of the follow loop, which the service layer runs on each wakeup. */
  follow(): Promise<void>;
  close(): Promise<void>;
}

const writePrivate = async (file: string, value: unknown) => {
  await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${NodeCrypto.randomUUID()}`;
  await NodeFSP.writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
  await NodeFSP.rename(temporary, file);
};
const readJson = async <A>(file: string): Promise<A | undefined> =>
  NodeFSP.readFile(file, "utf8").then(
    (text) => JSON.parse(text) as A,
    () => undefined,
  );

const candidateFor = (installedSource: string, digest: string): JonesActionsCandidate => ({
  schema: 1,
  repository: "Jones-Systems/Jones-Code",
  source: FLEET.target.sourceSha,
  tree: FLEET.target.sourceTree,
  installedSource,
  workflow: ".github/workflows/artifact-cli-linux.yml",
  workflowId: 1,
  runId: 101,
  runAttempt: 2,
  ciRunId: 3,
  artifactId: 301,
  artifactName: "rehearsal",
  artifactDigest: `sha256:${digest}`,
  artifactBytes: 1,
  expiresAt: "2099-01-01T00:00:00Z",
  version: VERSION,
  platform: fixtureHost.platform,
  architecture: fixtureHost.architecture,
});

/**
 * One follower: the real operation ledger, target operations, JonesUpdater, fleet store and
 * FleetUpdates service, served through the real `jonesUpdates` and `jonesFleetUpdates` HTTP
 * groups behind the real scope checks. Only the native boundary (Actions, preparation worker and
 * launcher) is synthetic, and its evidence is durable in the follower's own home.
 */
export async function startFollower(profile: FollowerProfile): Promise<FollowerHost> {
  const home = await makePreparationHome();
  const environmentId = EnvironmentId.make(profile.environmentId);
  const enrollment: FleetEnrollment = {
    environmentId,
    enrollmentId: profile.enrollmentId,
    enabled: true,
    continueRunningThreads: false,
  };
  const installedPath = NodePath.join(home.base, "runtime", "rehearsal-installed.json");
  const launcherDir = NodePath.join(home.base, "runtime", "rehearsal-launcher");
  await writePrivate(installedPath, { sourceSha: FLEET.old.sourceSha });
  const installed = async () =>
    (await readJson<{ sourceSha: string }>(installedPath))?.sourceSha ?? FLEET.old.sourceSha;
  let mutateDigest = false;
  /**
   * Work that outlives the request that started it: a download's staging job keeps writing into
   * `home/runtime` after its HTTP reply, and an accepted request can still be writing when its
   * socket is torn down. `close` awaits both before it deletes the home.
   */
  const background = new Set<Promise<unknown>>();
  const track = <A>(work: Promise<A>): Promise<A> => {
    const entry = work.then(
      () => undefined,
      () => undefined,
    );
    background.add(entry);
    void entry.then(() => background.delete(entry));
    return work;
  };
  let current:
    | {
        readonly fleet: FleetUpdates["Service"];
        readonly updater: JonesUpdater;
        readonly app: {
          readonly handler: (request: Request) => Promise<Response>;
          readonly dispose: () => Promise<void>;
        };
      }
    | undefined;

  const build = async () => {
    const source = await installed();
    const committed = FLEET.sources.find((s) => s.sourceSha === source) ?? FLEET.old;
    const joins = new Map<string, PreparationJoin | "running">();
    const preparation: PreparationSupervisor = {
      start: () => {
        throw new Error("Rehearsal preparation runs through the updater host.");
      },
      run: async () => {
        throw new Error("Rehearsal preparation admits no other worker.");
      },
      inspect: (id) => joins.get(id) ?? "unknown",
      sweep: async () => ({ kind: "sweep", removed: 0, retained: 0, failed: 0, removedJobIds: [] }),
    };
    // Like server startup, a restarted host restores its retained, verified stage from disk.
    const retained = await restoreStagedSelection(home.base, BASELINE, fixtureHost).catch(
      () => undefined,
    );
    const restored = retained?.receipt.sourceSha === source ? undefined : retained;
    const state: JonesUpdateState = {
      source: "jones-actions",
      channel: "jones-main",
      phase: "available",
      ...(restored === undefined
        ? {}
        : {
            phase: "staged" as const,
            stagedHandle: restored.stagedHandle,
            message: "Downloaded and verified. Install is a separate action.",
            provenance: {
              repository: restored.receipt.repository,
              sourceSha: restored.receipt.sourceSha,
              sourceTree: restored.receipt.sourceTree,
              workflow: restored.receipt.workflow,
              runId: restored.receipt.runId,
              runAttempt: restored.receipt.runAttempt,
              artifactId: restored.receipt.artifactId,
              artifactDigest: restored.receipt.artifactDigest,
              payloadSha256: restored.receipt.archiveSha256,
              version: restored.receipt.version,
              platform: restored.receipt.platform,
              architecture: restored.receipt.architecture,
            },
          }),
      environmentId,
      currentVersion: committed.version,
      installedSource: {
        repository: "Jones-Systems/Jones-Code",
        sha: committed.sourceSha,
        tree: committed.sourceTree,
      },
      capability: {
        check: true,
        download: true,
        install: true,
        exactSource: true,
        operations: 1,
        boundAdmission: 1,
        ...(profile.recoveryPolicy ? { recoveryPolicy: 1 as const } : {}),
      },
    };
    const updater = new JonesUpdater(
      {
        initialState: state,
        platform: fixtureHost.platform,
        architecture: fixtureHost.architecture,
        installedSource: installed,
        prepare: (candidate, options) =>
          track(
            (async () => {
              const jobId = NodeCrypto.randomUUID();
              await options.onReserved?.(jobId);
              joins.set(jobId, "running");
              let settle!: (join: PreparationJoin) => void;
              const settled = new Promise<PreparationJoin>((resolve) => (settle = resolve));
              options.onStarted?.(settled);
              try {
                // The worker stages the real artifact; the server then adopts it only through the
                // production provenance gate, which binds artifact ID and digest together.
                const staged = await adoptPreparedStage({
                  baseDir: home.base,
                  dbPath: home.dbPath,
                  activeVersion: BASELINE,
                  candidate,
                  host: fixtureHost,
                  staged: await stageFixtureRuntime(home),
                });
                const join = { kind: "completed" as const, jobId };
                joins.set(jobId, join);
                settle(join);
                await options.onAdopting?.();
                return {
                  stagedHandle: staged.stagedHandle,
                  version: staged.receipt.version,
                  payloadSha256: staged.receipt.payloadSha256,
                  // As in the server: the verified selection survives a restart.
                  publishSelection: async (replacement?: unknown) => {
                    if (replacement !== undefined)
                      throw new Error("The rehearsal follower does not replace a retained stage.");
                    await retainStagedSelection(staged);
                  },
                };
              } catch (cause) {
                const join = {
                  kind: "failed" as const,
                  jobId,
                  reason: cause instanceof Error ? cause.message : String(cause),
                };
                joins.set(jobId, join);
                settle(join);
                throw cause;
              }
            })(),
          ),
        install: async () => {},
      },
      {
        check: async (input) => {
          const from = FLEET.sources.findIndex((s) => s.sourceSha === input.installedSource);
          const to = FLEET.sources.findIndex((s) => s.sourceSha === input.targetSource);
          // Like the Actions client, an exact target behind the installed build is refused.
          if (input.targetSource !== undefined && to >= 0 && to < from)
            return {
              state: "blocked",
              reason: "target-older-than-installed",
              retryAfterMs: 60_000,
            };
          const digest = mutateDigest ? "9".repeat(64) : "d".repeat(64);
          mutateDigest = false;
          return { state: "available", candidate: candidateFor(input.installedSource, digest) };
        },
      },
    );
    const fleetStore = createFleetHostStore(home.base);
    const recovery = createRecoveryPreflights({
      snapshot: () => updater.snapshot(),
      nativeSupported: () => profile.recoveryPolicy,
      now: () => Date.now(),
      measure: async () => ({
        firstInstall: false,
        sameVolume: true,
        bytes: 100,
        availableBytes: 100,
        copyRequiredBytes: 200,
        cloneRequiredBytes: 10,
        clone: { status: "proved" },
      }),
    });
    const reconcileNative = async (operationId: string): Promise<OperationReconciliation> => {
      const record = await readJson<LauncherRecord>(
        NodePath.join(launcherDir, `${operationId}.json`),
      );
      if (record === undefined) return { state: "absent", operationId };
      const target = FLEET.sources.find((s) => s.sourceSha === record.targetSource)!;
      return {
        state: record.state,
        operationId,
        binding: record.binding,
        updateId: operationId,
        outcome: {
          status: record.state,
          fromVersion: record.binding.currentVersion,
          targetVersion: target.version,
        },
      };
    };
    const operations = createTargetOperations({
      key: home.base,
      ledger: createOperationLedger(home.base),
      fleetStore,
      updater,
      preparation,
      refreshPolicy: async () => {},
      install: async (input) => {
        // The launcher's durable acceptance and commit, written before the service restarts.
        await writePrivate(NodePath.join(launcherDir, `${input.operationId}.json`), {
          operationId: input.operationId,
          binding: {
            environmentId: input.environmentId,
            currentVersion: input.currentVersion,
            expectedInstalledSource: input.expectedInstalledSource,
            targetSource: input.targetSource,
            stagedHandle: input.stagedHandle,
          },
          state: "committed",
          targetSource: input.targetSource,
        } satisfies LauncherRecord);
        await writePrivate(installedPath, { sourceSha: input.targetSource });
        return { ...updater.snapshot(), phase: "installing" };
      },
      reconcileNative,
      onFailure: () => {},
      ...(profile.recoveryPolicy
        ? { recovery: { validate: recovery.validate, observed: async () => "clone" as const } }
        : {}),
    });
    await operations.reconcile();
    const fleet = await Effect.runPromise(
      makeFleetUpdates({
        environmentId,
        serviceMode: true,
        store: fleetStore,
        relation: sourceRelation,
        updates: {
          fleetOperationsSupported: true,
          state: () => Effect.sync(() => updater.snapshot()),
          stageExact: () => Effect.sync(() => updater.snapshot()),
          downloadExact: () => Effect.sync(() => updater.snapshot()),
          installForOperation: () => Effect.sync(() => updater.snapshot()),
          guardAutomaticStageRetirementAuthority: () => Effect.succeed({ safe: true }),
          retireStagedOperation: () => Effect.succeed({ retired: false }),
          reconcileOperation: (operationId) => Effect.promise(() => reconcileNative(operationId)),
          refreshPolicy: Effect.undefined,
        },
        quiet: {
          lastInputAt: Effect.succeed(0),
          runningTerminals: Effect.succeed(0),
          work: Effect.succeed({
            activeRuns: 0,
            unheldQueuedRuns: 0,
            processEffects: 0,
            backgroundTasks: 0,
            pendingRequests: [],
          }),
        },
      }).pipe(Effect.provide(NodeServices.layer)),
    );
    const call = <A>(work: () => Promise<A>) => Effect.promise(work);
    const updates = Layer.mock(JonesUpdates)({
      operationReceiptReadsSupported: true,
      fleetOperationsSupported: true,
      state: () => Effect.sync(() => updater.snapshot()),
      operationStart: (input) => call(() => operations.start(input)),
      operationStartBound: (input) => call(() => operations.start(input)),
      operationFence: (input) => call(() => operations.fence(input)),
      operationFenceBound: (input) => call(() => operations.fence(input)),
      operationRead: (input) => call(() => operations.read(input)),
      operationStop: (input) => call(() => operations.stop(input)),
      recoveryPreflight: (input) => call(() => recovery.preflight(input)),
    });
    const auth = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
      authenticateHttpRequest: (request) =>
        request.headers.authorization === "Bearer rehearsal-operator"
          ? Effect.succeed({
              sessionId: AuthSessionId.make("rehearsal-session"),
              subject: "rehearsal-operator",
              method: "bearer-access-token",
              scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
            })
          : Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError()),
    });
    const api = HttpApi.make("environment")
      .add(EnvironmentHttpApi.groups.jonesUpdates)
      .add(EnvironmentHttpApi.groups.jonesFleetUpdates);
    const routes = HttpApiBuilder.layer(api).pipe(
      Layer.provide(fleetUpdatesHttpApiLayer),
      Layer.provide(jonesUpdatesHttpApiLayer),
      Layer.provide(Layer.succeed(FleetUpdates, fleet)),
      Layer.provide(updates),
      Layer.provide(
        Layer.succeed(
          JonesSourceRelation,
          JonesSourceRelation.of({
            relation: sourceRelation,
            // The synthetic fleet has a commit history but no GitHub pull requests.
            changes: () => Effect.succeed({ status: "unavailable", changes: [] }),
          }),
        ),
      ),
      Layer.provide(AuthHttp.layerAuthenticatedAuth),
      Layer.provide(auth),
      Layer.provide(HttpServer.layerServices),
    );
    return { fleet, updater, app: HttpRouter.toWebHandler(routes, { disableLogger: true }) };
  };

  current = await build();
  await Effect.runPromise(
    current.fleet.enroll({ enrollment, expectedEnrollmentId: null }).pipe(Effect.orDie),
  );
  const handle = async (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks);
      const headers = new Headers();
      for (const [key, value] of Object.entries(request.headers))
        if (typeof value === "string") headers.set(key, value);
      const reply = await current!.app.handler(
        new Request(`http://${request.headers.host}${request.url}`, {
          ...(request.method === undefined ? {} : { method: request.method }),
          headers,
          ...(body.length === 0 ? {} : { body }),
        }),
      );
      const payload = Buffer.from(await reply.arrayBuffer());
      response.writeHead(reply.status, Object.fromEntries(reply.headers.entries()));
      response.end(payload);
    } catch {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
  };
  const server = NodeHttp.createServer((request, response) => {
    void track(handle(request, response));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Follower has no port.");
  return {
    profile,
    environmentId,
    enrollment,
    home,
    directUrl: `http://127.0.0.1:${address.port}`,
    installed,
    setInstalled: (sourceSha) => writePrivate(installedPath, { sourceSha }),
    installCount: async () =>
      (await NodeFSP.readdir(launcherDir).catch(() => [] as string[])).filter((name) =>
        name.endsWith(".json"),
      ).length,
    restart: async () => {
      const previous = current!;
      current = await build();
      await previous.app.dispose();
    },
    mutateNextDigest: () => {
      mutateDigest = true;
    },
    services: () => ({ fleet: current!.fleet, updater: current!.updater }),
    follow: () => Effect.runPromise(current!.fleet.follow),
    close: async () => {
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
      // Quiesce every writer before the home goes: accepted requests and staging jobs first, then
      // anything they started in turn.
      while (background.size > 0) await Promise.allSettled(background);
      await current?.app.dispose();
      while (background.size > 0) await Promise.allSettled(background);
      await home.remove();
    },
  };
}
