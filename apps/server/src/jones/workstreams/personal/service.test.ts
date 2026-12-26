/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Agent from "./agentService.ts";
import * as Access from "../../../mcp/McpToolAccess.ts";
import * as Invocation from "../../../mcp/McpInvocationContext.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import {
  EnvironmentId,
  PlanId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { WorkstreamToolkit, assignmentResult } from "../../mcp/workstreams/tools.ts";
import { handlers } from "../../mcp/workstreams/handlers.ts";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type * as Profile from "@t3tools/contracts/jones/sidebarProfiles";
import * as P from "@t3tools/contracts/jones/workstreamsPersonal";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import { layerCallingEnvironment } from "../../peerTransport/CallingEnvironment.testkit.ts";
import * as Deferred from "effect/Deferred";
import * as Queue from "effect/Queue";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Config from "../../../config.ts";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import { runMigrations as runUpstreamMigrations } from "../../../persistence/Migrations.ts";
import {
  makeRun,
  providerThreadUpdated,
  runUpdated,
  threadCreated,
} from "../../orchestration/OrphanedRunRecords.testkit.ts";
import { runMigrations as runJonesMigrations } from "../../persistence/JonesMigrations.ts";
import peerLinksMigration from "../../persistence/Migrations/119_JonesPeerEnvironmentLinks.ts";
import migration from "../../persistence/Migrations/153_JonesPersonalWorkstreams.ts";
import lifecycleMigration from "../../persistence/Migrations/159_JonesWorkstreamLifecycleRevision.ts";
import snoozeMigration from "../../persistence/Migrations/160_JonesWorkstreamSnooze.ts";
import nameIconMigration from "../../persistence/Migrations/161_JonesWorkstreamNameIcons.ts";
import fleetMigration from "../../persistence/Migrations/168_JonesPersonalWorkstreamFleet.ts";
import routedUnseenMigration from "../../persistence/Migrations/182_JonesWorkstreamRoutedUnseen.ts";
import descriptionsMigration from "../../persistence/Migrations/200_JonesWorkstreamDescriptions.ts";
import alwaysShowMigration from "../../persistence/Migrations/195_JonesWorkstreamAlwaysShow.ts";
import * as SidebarProfileChanges from "../../sidebarProfiles/changes.ts";
import * as ProfileTools from "../../sidebarProfiles/mcpTools.ts";
import * as SidebarProfiles from "../../sidebarProfiles/service.ts";
import { sidebarProfilesRpcHandlers } from "../../sidebarProfiles/ws.ts";
import * as Personal from "./service.ts";
import * as FleetWorker from "./fleetWorker.ts";
import * as FleetProtocol from "./fleetProtocol.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../../peer/PeerMcpClient.ts";

const environmentId = EnvironmentId.make("synthetic-personal-server");
const threadId = ThreadId.make("synthetic-personal-thread");
const w = (id: string) =>
  P.newPersonalWorkstream({
    id,
    name: id,
    orderKey: "n",
    now: "2026-01-01T00:00:00.000Z",
    origin: "fixture",
  });
const database = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT PRIMARY KEY, deleted_at TEXT, title TEXT NOT NULL DEFAULT 'Historical conversation', payload_json TEXT NOT NULL DEFAULT '{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id) VALUES(${threadId})`;
    yield* sql`CREATE TABLE auth_sessions (
      session_id TEXT PRIMARY KEY, subject TEXT NOT NULL, method TEXT NOT NULL,
      scopes TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT
    )`;
    yield* peerLinksMigration;
    yield* migration;
    yield* lifecycleMigration;
    yield* snoozeMigration;
    yield* nameIconMigration;
    yield* fleetMigration;
    yield* routedUnseenMigration;
    yield* descriptionsMigration;
    yield* alwaysShowMigration;
  }),
).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
const dependencies = Layer.mergeAll(
  database,
  Config.ServerConfig.layerTest(process.cwd(), { prefix: "personal-workstreams-test-" }),
  Layer.succeed(Environment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(environmentId),
  }),
).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)));
const fixture = Personal.layer.pipe(Layer.provideMerge(dependencies));
const fresh = Personal.PersonalWorkstreams.pipe(Effect.provide(Personal.layer));
const decodePeerApply = Schema.decodeUnknownEffect(FleetProtocol.FleetPeerApplyDefinition);

it.effect(
  "commits a fleet edit on the laptop and keeps an offline close request across service restart",
  () =>
    Effect.gen(function* () {
      const service = yield* Personal.PersonalWorkstreams;
      const group = w("offline-group");
      yield* service.put(group);
      const peer = EnvironmentId.make("offline-peer");
      yield* service.designateFleet([
        { environmentId: peer, linkGeneration: "enrolled-generation" },
      ]);
      const rename = {
        requestId: "rename-request",
        workstreamId: group.id,
        expected: group,
        action: { kind: "edit", patch: { name: "Renamed on the laptop" } },
      } as const;
      const saved = yield* service.requestOperation(rename);
      const renamed = saved.workstream!;
      assert.equal(renamed.name, "Renamed on the laptop");
      assert.deepEqual(saved.operation.peers, [
        { environmentId: peer, state: "pending", reason: null },
      ]);
      assert.deepEqual(yield* service.requestOperation(rename), saved);
      assert.equal(
        (yield* service.put(w("legacy-write")).pipe(Effect.flip)).code,
        "authority_required",
      );
      const requested = yield* service.requestOperation({
        requestId: "close-request",
        workstreamId: group.id,
        expected: renamed,
        action: { kind: "edit", patch: { lifecycle: "completed" } },
      });
      assert.equal(requested.workstream?.lifecycle, "active");
      assert.equal(requested.operation.requestedLifecycle, "completed");
      const reloaded = yield* fresh;
      const snapshot = yield* reloaded.snapshot();
      assert.deepEqual(snapshot.workstreams, [renamed]);
      assert.deepEqual(snapshot.fleet?.operations, [requested.operation]);
      assert.equal(
        (yield* reloaded
          .assign({ threadId, workstream: renamed, expectedRevision: 0 })
          .pipe(Effect.flip)).code,
        "operation_pending",
      );
      const changed = yield* reloaded.changeRoster(peer, requested.operation.rosterRevision, null);
      assert.equal(changed.operations[0]?.status, "stale");
      yield* reloaded.finalizeOperation(requested.operation.requestId);
      assert.equal((yield* reloaded.snapshot()).workstreams[0]?.lifecycle, "active");
      const input = {
        requestId: requested.operation.requestId,
        cancellationId: "cancel-stale-close",
      };
      const cancelled = yield* reloaded.cancelOperation(input);
      assert.deepEqual(yield* reloaded.cancelOperation(input), cancelled);
      const closed = yield* reloaded.requestOperation({
        requestId: "close-solo",
        workstreamId: renamed.id,
        expected: cancelled.workstream,
        action: { kind: "edit", patch: { lifecycle: "completed" } },
      });
      assert.equal(closed.operation.status, "applied");
      assert.equal(closed.workstream?.lifecycle, "completed");
    }).pipe(Effect.provide(fixture)),
);

const resolvedFleetLink = (id: EnvironmentId): PeerLinks.ResolvedPeerLink => ({
  generation: "generation",
  url: "https://peer.invalid",
  token: "synthetic",
  capabilities: { repositoryIdentity: false, workstreamsPersonalFleet: { version: 1 } },
  link: {
    environmentId: id,
    label: id,
    urls: ["https://peer.invalid"],
    access: "auto",
    linkedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
    expiresAt: DateTime.makeUnsafe("2999-01-01T00:00:00.000Z"),
    lastReachedAt: null,
    lastError: null,
  },
});

it.effect("backs off idle fleet reads, wakes on designation and resolves once per enrollment", () =>
  Effect.gen(function* () {
    const service = yield* Personal.PersonalWorkstreams;
    const peer = EnvironmentId.make("sleeping-peer");
    let reads = 0;
    let resolves = 0;
    let handshakes = 0;
    const dependencies = Layer.mergeAll(
      Layer.succeed(Personal.PersonalWorkstreams, {
        ...service,
        currentFleetMembers: Effect.suspend(() => {
          reads++;
          return service.currentFleetMembers;
        }),
      }),
      Layer.mock(PeerLinks.PeerLinks)({
        currentGeneration: () => Effect.succeedSome("generation"),
        subscribeChanges: Effect.succeed(Effect.never),
        resolve: (id) =>
          Effect.sync(() => {
            resolves++;
            return resolvedFleetLink(id);
          }),
        recordOutcome: () => Effect.void,
      }),
      layerCallingEnvironment,
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.suspend(() => {
            handshakes++;
            return Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({ request, cause: "ECONNRESET" }),
              }),
            );
          }),
        ),
      ),
    );
    const ctx = yield* Layer.build(
      FleetWorker.workerLayer.pipe(
        Layer.provide(PeerMcpClient.layer.pipe(Layer.provideMerge(dependencies))),
      ),
    );
    yield* TestClock.adjust("2 minutes");
    assert.equal(reads, 5);
    yield* TestClock.adjust("3 minutes");
    assert.equal(reads, 7);
    assert.equal(resolves, 0);
    const worker = Context.get(ctx, FleetWorker.WorkstreamFleetWorker);
    yield* worker.manage({ kind: "designate", peerEnvironmentIds: [peer] });
    yield* TestClock.adjust(0);
    assert.equal(handshakes, 1);
    assert.equal(resolves, 1);
    yield* TestClock.adjust("15 seconds");
    assert.equal(handshakes, 3);
    yield* TestClock.adjust("19 seconds");
    assert.equal(handshakes, 3);
    yield* TestClock.adjust("1 second");
    assert.equal(handshakes, 4);
    assert.equal(resolves, 4);
  }).pipe(Effect.provide(fixture)),
);

it.effect("backs off peers waiting for an owner and wakes on local work and link changes", () =>
  Effect.gen(function* () {
    const service = yield* Personal.PersonalWorkstreams;
    const peer = EnvironmentId.make("waiting-peer");
    const linkChanges = yield* Queue.unbounded<EnvironmentId>();
    let enrollments = 0;
    const worker = yield* FleetWorker.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(PeerLinks.PeerLinks)({
            currentGeneration: () => Effect.succeedSome("generation"),
            resolve: (id) => Effect.succeed(resolvedFleetLink(id)),
            subscribeChanges: Effect.succeed(Queue.take(linkChanges)),
          }),
          Layer.mock(PeerMcpClient.PeerMcpClient)({
            call: (input) =>
              Effect.sync(() => {
                assert.equal(input.tool, "t3_workstream_fleet_enroll");
                enrollments++;
                return {
                  environmentId: peer,
                  state: "approval_required",
                } as typeof input.success.Type;
              }),
          }),
        ),
      ),
    );
    yield* worker.manage({ kind: "designate", peerEnvironmentIds: [peer] });
    yield* Effect.forkScoped(worker.run);
    yield* TestClock.adjust("29 seconds");
    assert.equal(enrollments, 1);
    yield* TestClock.adjust("1 second");
    assert.equal(enrollments, 2);
    yield* Queue.offer(linkChanges, peer);
    yield* TestClock.adjust(0);
    assert.equal(enrollments, 3);
    yield* service.requestOperation({
      requestId: "wake-waiting-peer",
      workstreamId: "waiting",
      expected: null,
      action: { kind: "create", name: "Waiting", orderKey: "n" },
    });
    yield* TestClock.adjust(0);
    assert.equal(enrollments, 4);
  }).pipe(Effect.provide(fixture)),
);

it.effect(
  "isolates a sleeping peer, wakes for new operations and retries unknown writes by reading",
  () =>
    Effect.gen(function* () {
      const service = yield* Personal.PersonalWorkstreams;
      const asleep = EnvironmentId.make("asleep");
      const awake = EnvironmentId.make("awake");
      const failure = new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "Synthetic lost route",
      });
      let probes = 0;
      let reads = 0;
      let writes = 0;
      let remote: P.PersonalWorkstream | null = null;
      const worker = yield* FleetWorker.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(PeerLinks.PeerLinks)({
              currentGeneration: () => Effect.succeedSome("generation"),
              subscribeChanges: Effect.succeed(Effect.never),
              resolve: (id) => Effect.succeed(resolvedFleetLink(id)),
            }),
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              call: (input) =>
                Effect.gen(function* () {
                  if (input.environmentId === asleep) {
                    probes++;
                    return yield* failure;
                  }
                  switch (input.tool) {
                    case "t3_workstream_fleet_enroll":
                      return { environmentId: awake, state: "approved" };
                    case "t3_workstream_definitions_list":
                      return { workstreams: [] };
                    case "t3_workstream_definition_read":
                      reads++;
                      return {
                        workstream: remote,
                        lastRequestId: remote ? "new-group" : null,
                        lastOrdinal: null,
                      };
                    case "t3_workstream_definition_apply":
                      writes++;
                      remote = (yield* decodePeerApply(input.arguments).pipe(Effect.orDie))
                        .candidate;
                      return yield* failure;
                    default:
                      return yield* Effect.die("Unexpected fleet call");
                  }
                }).pipe(Effect.map((value) => value as typeof input.success.Type)),
            }),
          ),
        ),
      );
      yield* worker.manage({ kind: "designate", peerEnvironmentIds: [asleep, awake] });
      yield* Effect.forkScoped(worker.run);
      yield* TestClock.adjust("35 seconds");
      assert.equal(probes, 4);
      yield* service.requestOperation({
        requestId: "new-group",
        workstreamId: "group",
        expected: null,
        action: { kind: "create", name: "Group", orderKey: "n" },
      });
      yield* TestClock.adjust(0);
      assert.equal(probes, 5);
      assert.equal(writes, 1);
      const states = Effect.map(service.pendingOperations, (ops) =>
        ops[0]?.peers.map((leg) => leg.state),
      );
      assert.deepEqual(yield* states, ["blocked", "unknown"]);
      yield* TestClock.adjust("5 seconds");
      assert.deepEqual(yield* states, ["blocked", "delivered"]);
      yield* TestClock.adjust("10 seconds");
      assert.equal(probes, 7);
      assert.equal(reads, 2);
      assert.equal(writes, 1);
    }).pipe(Effect.provide(fixture)),
);

it.effect(
  "a returning fleet recovers a lost close receipt and retains a peer's active assignment on cancellation",
  () =>
    Effect.gen(function* () {
      const laptop = yield* Personal.PersonalWorkstreams;
      const laptopSql = yield* SqlClient.SqlClient;
      const eastId = EnvironmentId.make("east-peer");
      const westId = EnvironmentId.make("west-peer");
      for (const id of [eastId, westId])
        yield* laptopSql`INSERT INTO jones_peer_environment_links
          (environment_id, secret_name, label, urls_json, access, linked_at, expires_at, fenced)
          VALUES (${id}, 'generation', ${id}, '[]', 'auto', '2026-01-01T00:00:00.000Z',
            '2999-01-01T00:00:00.000Z', 1)`;
      const caller = { sessionId: "laptop-mcp-session", label: "Synthetic laptop" };
      const addPeer = Effect.fn("WorkstreamFleetTest.addPeer")(function* (id: EnvironmentId) {
        const ctx = yield* Layer.build(
          Layer.fresh(Personal.layer).pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                Layer.fresh(database),
                Layer.succeed(Environment.ServerEnvironmentIdentity, {
                  getEnvironmentId: Effect.succeed(id),
                }),
              ),
            ),
          ),
        );
        const sql = Context.get(ctx, SqlClient.SqlClient);
        yield* sql`INSERT INTO auth_sessions VALUES (${caller.sessionId}, 'mcp-client',
        'bearer-access-token', '["orchestration:operate"]', '2999-01-01T00:00:00.000Z', NULL)`;
        return Context.get(ctx, Personal.PersonalWorkstreams);
      });
      const east = yield* addPeer(eastId);
      const west = yield* addPeer(westId);
      const group = w("fleet-group");
      for (const service of [laptop, east, west]) yield* service.put(group);
      const remoteOnly = w("peer-only-group");
      yield* east.put(remoteOnly);
      const westOnly = { ...remoteOnly, name: "West's original Workstream" };
      yield* west.put(westOnly);
      for (const peer of [east, west]) {
        assert.equal(
          (yield* peer.proposeFollower(environmentId, caller)).state,
          "approval_required",
        );
        assert.equal(
          (yield* peer.readPeerDefinition(environmentId, group.id, caller).pipe(Effect.flip)).code,
          "authority_required",
        );
        yield* peer.approveFollower(environmentId, caller.sessionId);
        assert.equal((yield* peer.put(group).pipe(Effect.flip)).code, "authority_required");
      }
      yield* west.assign({ threadId, workstream: group, expectedRevision: 0 });
      const targets = new Map([
        [eastId, east],
        [westId, west],
      ]);
      let westOffline = true;
      let eastOffline = false;
      let dropEastCloseReply = true;
      let replaceEastDuringFinalClose = false;
      const networkError = new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "Synthetic lost route",
      });
      const worker = yield* FleetWorker.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(PeerLinks.PeerLinks)({
              currentGeneration: () => Effect.succeedSome("generation"),
              resolve: (id) => Effect.succeed(resolvedFleetLink(id)),
            }),
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              call: (input) =>
                Effect.gen(function* () {
                  const peer = targets.get(input.environmentId);
                  if (
                    !peer ||
                    (input.environmentId === westId && westOffline) ||
                    (input.environmentId === eastId && eastOffline)
                  )
                    return yield* networkError;
                  assert.equal(input.expectedGeneration, "generation");
                  if (input.tool === "t3_workstream_fleet_enroll")
                    return yield* peer.proposeFollower(environmentId, caller);
                  if (input.tool === "t3_workstream_definition_read")
                    return yield* peer.readPeerDefinition(
                      environmentId,
                      String(input.arguments.workstreamId),
                      caller,
                    );
                  if (input.tool === "t3_workstream_definitions_list")
                    return yield* peer.readPeerDefinitions(environmentId, caller);
                  assert.equal(input.tool, "t3_workstream_definition_apply");
                  const definition = yield* decodePeerApply(input.arguments);
                  const result = yield* peer.applyPeerDefinition(definition, caller);
                  if (definition.closing && input.environmentId === eastId && dropEastCloseReply) {
                    dropEastCloseReply = false;
                    return yield* networkError;
                  }
                  if (
                    definition.closing &&
                    input.environmentId === westId &&
                    replaceEastDuringFinalClose
                  )
                    yield* laptopSql`UPDATE jones_peer_environment_links
                      SET secret_name = 'replacement' WHERE environment_id = ${eastId}`;
                  return result;
                }).pipe(
                  Effect.mapError(() => networkError),
                  Effect.map((value) => value as typeof input.success.Type),
                ),
            }),
          ),
        ),
      );
      yield* worker.manage({ kind: "designate", peerEnvironmentIds: [eastId, westId] });
      yield* laptop.requestOperation({
        requestId: "close-fleet",
        workstreamId: group.id,
        expected: group,
        action: { kind: "edit", patch: { lifecycle: "completed" } },
      });
      yield* worker.reconcile;
      assert.equal((yield* east.readDefinitions([group.id]))[0]?.lifecycle, "active");
      westOffline = false;
      yield* worker.reconcile;
      assert.equal((yield* east.readDefinitions([group.id]))[0]?.lifecycle, "completed");
      assert.equal((yield* laptop.snapshot()).fleet?.operations[0]?.peers[0]?.state, "unknown");
      yield* worker.reconcile;
      let canonical = yield* laptop.snapshot();
      assert.equal(canonical.workstreams[0]?.lifecycle, "active");
      assert.deepEqual(
        canonical.fleet?.operations[0]?.peers.map(({ state }) => state),
        ["delivered", "guard_rejected"],
      );
      eastOffline = true;
      const removal = yield* worker.manage({
        kind: "remove",
        environmentId: eastId,
        expectedRosterRevision: canonical.fleet!.rosterRevision,
      });
      const restored = yield* laptop.cancelOperation({
        requestId: "close-fleet",
        cancellationId: "cancel-fleet-close",
      });
      yield* laptop.requestOperation({
        requestId: "rename-after-cancel",
        workstreamId: group.id,
        expected: restored.workstream,
        action: { kind: "edit", patch: { name: "Laptop renamed during recovery" } },
      });
      yield* worker.reconcile;
      assert.equal((yield* east.readDefinitions([group.id]))[0]?.lifecycle, "completed");
      assert.equal(
        (yield* laptop.snapshot()).fleet?.operations
          .find((operation) => operation.kind === "recovery")
          ?.peers.find((peer) => peer.environmentId === eastId)?.state,
        "blocked",
      );
      eastOffline = false;
      yield* worker.reconcile;
      const [restoredEast] = yield* east.readDefinitions([group.id]);
      assert.equal(restoredEast?.lifecycle, "active");
      assert.equal(restoredEast?.name, group.name);
      assert.equal(
        (yield* laptop.snapshot()).fleet?.operations.some(
          (operation) => operation.kind === "recovery",
        ),
        false,
      );
      yield* worker.manage({
        kind: "enroll",
        environmentId: eastId,
        expectedRosterRevision: removal.rosterRevision,
      });
      yield* worker.reconcile;
      canonical = yield* laptop.snapshot();
      const discovered = canonical.fleet?.operations.find(
        (operation) =>
          operation.status === "discovered" && operation.peers[0]?.environmentId === eastId,
      );
      assert.equal(discovered?.peers[0]?.observed?.name, remoteOnly.name);
      assert.equal(
        (yield* laptop
          .resolveOperation({
            requestId: discovered!.requestId,
            resolutionId: "stale-observation",
            environmentId: eastId,
            expectedObservationKey: "0".repeat(64),
            choice: "use_peer",
          })
          .pipe(Effect.flip)).code,
        "precondition_failed",
      );
      yield* laptop.resolveOperation({
        requestId: discovered!.requestId,
        resolutionId: "adopt-peer-only-group",
        environmentId: eastId,
        expectedObservationKey: discovered!.peers[0]!.observed!.key,
        choice: "use_peer",
      });
      yield* worker.reconcile;
      canonical = yield* laptop.snapshot();
      const conflict = canonical.fleet?.operations.find((operation) =>
        operation.peers.some((peer) => peer.environmentId === westId && peer.state === "conflict"),
      );
      assert.deepEqual(yield* west.readDefinitions([remoteOnly.id]), [westOnly]);
      assert.equal(
        conflict?.peers.find((peer) => peer.environmentId === westId)?.observed?.name,
        westOnly.name,
      );
      yield* laptop.resolveOperation({
        requestId: conflict!.requestId,
        resolutionId: "use-authority-after-discovery",
        environmentId: westId,
        expectedObservationKey: conflict!.peers.find((peer) => peer.environmentId === westId)!
          .observed!.key,
        choice: "use_authority",
      });
      yield* worker.reconcile;
      canonical = yield* laptop.snapshot();
      assert.deepEqual(canonical.fleet?.operations, []);
      assert.deepEqual(
        yield* east.readDefinitions([group.id]),
        yield* laptop.readDefinitions([group.id]),
      );
      assert.deepEqual(
        yield* west.readDefinitions([remoteOnly.id]),
        yield* laptop.readDefinitions([remoteOnly.id]),
      );
      assert.equal((yield* west.readThread(threadId)).assignment.workstreamId, group.id);
      yield* west.assign({ threadId, workstream: null, expectedRevision: 1 });
      const [resumed] = yield* laptop.readDefinitions([group.id]);
      const snoozed = yield* laptop.requestOperation({
        requestId: "snooze-from-faster-device",
        workstreamId: group.id,
        expected: resumed!,
        action: {
          kind: "edit",
          patch: {
            snoozedAt: "2026-02-02T00:00:00.000Z",
            snoozedUntil: "2026-02-03T00:00:00.000Z",
          },
        },
      });
      const unsnoozed = yield* laptop.requestOperation({
        requestId: "unsnooze-from-slower-device",
        workstreamId: group.id,
        expected: snoozed.workstream,
        action: {
          kind: "edit",
          patch: { snoozedAt: "2026-02-01T00:00:00.000Z", snoozedUntil: null },
        },
      });
      assert.equal(unsnoozed.workstream?.snoozedAt, "2026-02-01T00:00:00.000Z");
      assert.equal(unsnoozed.workstream?.snoozedUntil, null);
      yield* worker.reconcile;
      for (const peer of [east, west])
        assert.deepEqual(yield* peer.readDefinitions([group.id]), [unsnoozed.workstream!]);
      yield* laptop.requestOperation({
        requestId: "close-fleet-again",
        workstreamId: group.id,
        expected: unsnoozed.workstream,
        action: { kind: "edit", patch: { lifecycle: "abandoned" } },
      });
      replaceEastDuringFinalClose = true;
      yield* worker.reconcile;
      assert.equal((yield* laptop.readDefinitions([group.id]))[0]?.lifecycle, "active");
      assert.equal(
        (yield* laptop.snapshot()).fleet?.operations[0]?.peers.find(
          (peer) => peer.environmentId === eastId,
        )?.reason,
        "peer_link_changed",
      );
      replaceEastDuringFinalClose = false;
      yield* laptopSql`UPDATE jones_peer_environment_links
        SET secret_name = 'generation' WHERE environment_id = ${eastId}`;
      yield* worker.reconcile;
      assert.equal((yield* laptop.readDefinitions([group.id]))[0]?.lifecycle, "abandoned");
      assert.deepEqual((yield* laptop.snapshot()).fleet?.operations, []);
    }).pipe(Effect.provide(fixture)),
);

it.effect("keeps a cancelled close fenced after release and reapproval of the same peer", () =>
  Effect.gen(function* () {
    const follower = yield* Personal.PersonalWorkstreams;
    const sql = yield* SqlClient.SqlClient;
    const authorityEnvironmentId = EnvironmentId.make("synthetic-laptop-authority");
    const caller = { sessionId: "synthetic-link-session", label: "Synthetic laptop" };
    yield* sql`INSERT INTO auth_sessions VALUES (${caller.sessionId}, 'mcp-client',
      'bearer-access-token', '["orchestration:operate"]', '2999-01-01T00:00:00.000Z', NULL)`;
    const group = w("fenced-workstream");
    yield* follower.put(group);
    yield* follower.proposeFollower(authorityEnvironmentId, caller);
    yield* follower.approveFollower(authorityEnvironmentId, caller.sessionId);
    const input = { authorityEnvironmentId, workstreamId: group.id, expected: group };
    const recovery = yield* follower.applyPeerDefinition(
      { ...input, requestId: "close-recovery", ordinal: 2, candidate: group, closing: false },
      caller,
    );
    assert.equal(recovery.state, "delivered");
    yield* follower.releaseFollower(authorityEnvironmentId);
    yield* follower.proposeFollower(authorityEnvironmentId, caller);
    yield* follower.approveFollower(authorityEnvironmentId, caller.sessionId);
    const lateClose = yield* follower.applyPeerDefinition(
      {
        ...input,
        requestId: "cancelled-close",
        ordinal: 1,
        candidate: P.editPersonalWorkstream(
          group,
          { lifecycle: "completed" },
          "2026-02-01T00:00:00.000Z",
          "synthetic-laptop",
        ),
        closing: true,
      },
      caller,
    );
    assert.equal(lateClose.state, "conflict");
    assert.deepEqual(yield* follower.readDefinitions([group.id]), [group]);
  }).pipe(Effect.provide(fixture)),
);

it.effect("persists a name icon, its explicit clear, and a snooze across legacy writes", () =>
  Effect.gen(function* () {
    const service = yield* Personal.PersonalWorkstreams;
    const legacy = w("icons");
    const snoozedUntil = "2026-02-01T00:00:00.000Z";
    const snoozed = P.editPersonalWorkstream(
      legacy,
      { snoozedAt: "2026-01-01T00:00:00.000Z", snoozedUntil },
      "2026-01-01T00:00:00.000Z",
      "fixture",
    );
    yield* service.put(snoozed);
    const selected = P.editPersonalWorkstream(
      { ...legacy, rev: snoozed.rev },
      { nameIconProjectKey: "project:one" },
      "2026-01-02T00:00:00.000Z",
      "fixture",
    );
    yield* service.put(selected);
    const legacyRename = { ...legacy, name: "Renamed", rev: selected.rev + 1 };
    yield* service.put(legacyRename, {
      ...legacy,
      rev: selected.rev,
      updatedAt: selected.updatedAt,
    });
    const reloaded = yield* fresh;
    const [renamed] = (yield* reloaded.snapshot()).workstreams;
    assert.equal(renamed?.name, "Renamed");
    assert.deepEqual(renamed?.nameIcon, selected.nameIcon);
    assert.equal(renamed?.snoozedUntil, snoozedUntil);
    const cleared = P.editPersonalWorkstream(
      renamed!,
      { nameIconProjectKey: null },
      "2026-01-03T00:00:00.000Z",
      "fixture",
    );
    yield* service.put(cleared);
    yield* service.put({ ...legacyRename, rev: cleared.rev + 1 });
    const [persisted] = (yield* reloaded.snapshot()).workstreams;
    assert.deepEqual(persisted?.nameIcon, cleared.nameIcon);
    assert.equal(persisted?.snoozedUntil, snoozedUntil);
  }).pipe(Effect.provide(fixture)),
);

it.effect("acknowledges exact routed assignments once and publishes one sequence for a batch", () =>
  Effect.gen(function* () {
    const s = yield* Personal.PersonalWorkstreams;
    const sql = yield* SqlClient.SqlClient;
    const otherId = ThreadId.make("other-routed-thread");
    yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id) VALUES(${otherId})`;
    const a = w("first");
    const b = w("second");
    const route = { markRoutedUnseen: true };
    const assign = (id: ThreadId, workstream: P.PersonalWorkstream, expectedRevision: number) =>
      s.assign({ threadId: id, workstream, expectedRevision }, route);

    yield* assign(threadId, a, 0);
    yield* assign(threadId, b, 1);
    const last = yield* assign(threadId, a, 2);
    yield* assign(otherId, a, 0);
    const before = yield* s.snapshot();
    const current = { threadId, workstreamId: a.id, revision: 3 };
    assert.deepInclude(before.routedUnseen ?? [], {
      ...current,
      routedAt: last.assignment.updatedAt,
    });
    assert.deepEqual(
      yield* s.acknowledgeRouted({
        arrivals: [
          { ...current, revision: 1 },
          { ...current, workstreamId: b.id },
        ],
      }),
      { acknowledgedCount: 0, sequence: before.sequence },
    );
    assert.deepEqual((yield* s.snapshot()).routedUnseen, before.routedUnseen);

    const ready = yield* Deferred.make<void>();
    const frames = yield* s.changes.pipe(
      Stream.tap(() => Deferred.succeed(ready, undefined)),
      Stream.take(2),
      Stream.runCollect,
      Effect.forkChild,
    );
    yield* Deferred.await(ready);
    assert.deepEqual(
      yield* s.acknowledgeRouted({
        arrivals: [current, current, { ...current, threadId: otherId, revision: 1 }],
      }),
      { acknowledgedCount: 2, sequence: before.sequence + 1 },
    );
    const [, acknowledged] = yield* Fiber.join(frames);
    assert.equal(acknowledged?.sequence, before.sequence + 1);
    assert.deepEqual(acknowledged?.routedUnseen, []);
    assert.deepEqual(acknowledged?.assignments, before.assignments);
    const retry = yield* assign(threadId, a, 2);
    assert.equal(retry.outcome, "already_satisfied");
    assert.equal(retry.sequence, acknowledged?.sequence);
    assert.deepEqual((yield* s.snapshot()).routedUnseen, []);
  }).pipe(Effect.provide(fixture)),
);

it.effect("manual moves, unassignment, and workstream deletion clear routed arrival rows", () =>
  Effect.gen(function* () {
    const s = yield* Personal.PersonalWorkstreams;
    const sql = yield* SqlClient.SqlClient;
    const a = w("routed");
    const b = w("manual");
    const route = (expectedRevision: number) =>
      s.assign({ threadId, workstream: a, expectedRevision }, { markRoutedUnseen: true });
    const assertCleared = Effect.gen(function* () {
      assert.deepEqual((yield* s.snapshot()).routedUnseen, []);
      assert.deepEqual(
        yield* sql`SELECT thread_id FROM jones_personal_workstream_routed_unseen`,
        [],
      );
    });

    yield* route(0);
    const same = yield* s.assign({ threadId, workstream: a, expectedRevision: 1 });
    assert.equal(same.outcome, "already_satisfied");
    assert.lengthOf((yield* s.snapshot()).routedUnseen ?? [], 1);
    yield* s.assign({ threadId, workstream: b, expectedRevision: 1 });
    yield* assertCleared;
    yield* route(2);
    yield* s.assign(
      { threadId, workstream: null, expectedRevision: 3 },
      { markRoutedUnseen: true },
    );
    yield* assertCleared;
    yield* route(4);
    yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at='deleted' WHERE thread_id=${threadId}`;
    assert.deepEqual((yield* s.snapshot()).routedUnseen, []);
    yield* s.put(P.deletePersonalWorkstream(a, "2026-01-03T00:00:00.000Z", "fixture"));
    yield* assertCleared;
  }).pipe(Effect.provide(fixture)),
);

it.effect(
  "setAlwaysShow toggles threads idempotently and snapshot hides settled or deleted rows",
  () =>
    Effect.gen(function* () {
      const s = yield* Personal.PersonalWorkstreams;
      const sql = yield* SqlClient.SqlClient;
      assert.deepEqual((yield* s.snapshot()).alwaysShow, []);
      assert.equal((yield* s.readThread(threadId)).alwaysShow, false);

      const enabled = yield* s.setAlwaysShow({ threadId, alwaysShow: true });
      assert.equal(enabled.alwaysShow, true);
      assert.isString(enabled.updatedAt);
      assert.equal((yield* s.readThread(threadId)).alwaysShow, true);
      assert.deepEqual((yield* s.snapshot()).alwaysShow, [
        { threadId, updatedAt: enabled.updatedAt! },
      ]);

      const repeated = yield* s.setAlwaysShow({ threadId, alwaysShow: true });
      assert.deepEqual(repeated, enabled);

      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json='{"settledOverride":"settled"}' WHERE thread_id=${threadId}`;
      assert.deepEqual((yield* s.snapshot()).alwaysShow, []);
      assert.equal((yield* s.readThread(threadId)).alwaysShow, false);
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json='{}' WHERE thread_id=${threadId}`;
      assert.lengthOf((yield* s.snapshot()).alwaysShow ?? [], 1);
      assert.equal((yield* s.readThread(threadId)).alwaysShow, true);

      const disabled = yield* s.setAlwaysShow({ threadId, alwaysShow: false });
      assert.equal(disabled.alwaysShow, false);
      assert.isNull(disabled.updatedAt);
      assert.equal(disabled.sequence, enabled.sequence + 1);
      assert.equal((yield* s.readThread(threadId)).alwaysShow, false);
      assert.deepEqual((yield* s.snapshot()).alwaysShow, []);

      const disabledAgain = yield* s.setAlwaysShow({ threadId, alwaysShow: false });
      assert.equal(disabledAgain.sequence, disabled.sequence);
    }).pipe(Effect.provide(fixture)),
);

it.effect("desired-first retries, ABA/CAS rollback, LWW and terminal deletion use real SQL", () =>
  Effect.gen(function* () {
    const s = yield* Personal.PersonalWorkstreams;
    const a = w("a"),
      b = w("b");
    const first = yield* s.assign({ threadId, workstream: a, expectedRevision: 0 });
    assert.equal(first.assignment.revision, 1);
    const retry = yield* s.assign({ threadId, workstream: a, expectedRevision: 0 });
    assert.equal(retry.outcome, "already_satisfied");
    assert.equal(retry.sequence, first.sequence);
    yield* s.assign({ threadId, workstream: b, expectedRevision: 1 });
    const rejected = yield* s
      .assign({
        threadId,
        workstream: P.editPersonalWorkstream(
          a,
          { name: "not committed" },
          "2026-01-02T00:00:00.000Z",
          "fixture",
        ),
        expectedRevision: 0,
      })
      .pipe(Effect.flip);
    assert.equal(rejected.code, "precondition_failed");
    assert.equal((yield* s.readDefinitions(["a"]))[0]?.name, "a");
    yield* s.assign({ threadId, workstream: null, expectedRevision: 2 });
    yield* s.assign({ threadId, workstream: a, expectedRevision: 3 });
    assert.equal(
      (yield* s.assign({ threadId, workstream: b, expectedRevision: 1 }).pipe(Effect.flip)).code,
      "precondition_failed",
    );
    const tomb = P.deletePersonalWorkstream(a, "2026-01-03T00:00:00.000Z", "fixture");
    yield* s.put(tomb);
    assert.equal((yield* s.readThread(threadId)).assignment.workstreamId, null);
    assert.equal((yield* s.readThread(threadId)).assignment.revision, 5);
    assert.equal((yield* s.put({ ...a, rev: 999 })).outcome, "superseded");
    const before = yield* s.snapshot();
    assert.equal(
      (yield* s
        .assign({ threadId, workstream: w("rollback"), expectedRevision: 0 })
        .pipe(Effect.flip)).code,
      "precondition_failed",
    );
    assert.deepEqual(yield* s.snapshot(), before);
    yield* s.put({ ...b, name: "z" });
    yield* s.put({ ...b, name: "c" });
    assert.equal((yield* s.readDefinitions(["b"]))[0]?.name, "z");
  }).pipe(Effect.provide(fixture)),
);

it.effect("closure checks settlement and retains membership when a thread wakes", () =>
  Effect.gen(function* () {
    const service = yield* Personal.PersonalWorkstreams;
    const sql = yield* SqlClient.SqlClient;
    const open = w("history");
    yield* service.assign({ threadId, workstream: open, expectedRevision: 0 });
    const completed = P.editPersonalWorkstream(
      open,
      { lifecycle: "completed" },
      "2026-01-02T00:00:00.000Z",
      "fixture",
    );
    assert.equal((yield* service.put(completed).pipe(Effect.flip)).code, "unsettled_threads");
    const settle = (state: string) =>
      sql`UPDATE orchestration_v2_projection_threads SET payload_json =
        json_object('title', 'Historical conversation', 'settledOverride', ${state})
        WHERE thread_id = ${threadId}`;
    yield* settle("settled");
    assert.equal((yield* service.put(completed)).outcome, "applied");
    yield* settle("active");
    assert.deepEqual(yield* service.members(open.id), [
      { threadId, title: "Historical conversation", settled: false },
    ]);
    assert.equal((yield* service.readThread(threadId)).assignment.workstreamId, open.id);
    assert.equal((yield* service.put({ ...open, rev: 100 })).outcome, "superseded");
    const reopened = P.editPersonalWorkstream(
      completed,
      { lifecycle: "active" },
      "2026-01-03T00:00:00.000Z",
      "fixture",
    );
    assert.equal((yield* service.put(reopened)).outcome, "applied");
    assert.equal((yield* service.readThread(threadId)).assignment.revision, 1);
    const abandoned = P.editPersonalWorkstream(
      reopened,
      { lifecycle: "abandoned" },
      "2026-01-04T00:00:00.000Z",
      "fixture",
    );
    assert.equal((yield* service.put(abandoned).pipe(Effect.flip)).code, "unsettled_threads");
  }).pipe(Effect.provide(fixture)),
);

it.effect("the single-environment agent tool leaves closure to the connected app", () =>
  Effect.gen(function* () {
    const service = yield* Personal.PersonalWorkstreams;
    const agent = yield* Agent.AgentWorkstreams;
    const open = w("agent-scope");
    yield* service.put(open);
    for (const lifecycle of ["completed", "abandoned"] as const) {
      const rejected = yield* agent.update({ id: open.id, lifecycle }).pipe(Effect.flip);
      assert.equal(rejected.code, "closure_unavailable");
    }
    assert.deepEqual((yield* service.readDefinitions([open.id]))[0], open);

    const closed = P.editPersonalWorkstream(
      open,
      { lifecycle: "completed" },
      "2026-01-02T00:00:00.000Z",
      "fixture",
    );
    yield* service.put(closed, open);
    const reopened = yield* agent.update({ id: open.id, lifecycle: "active" });
    assert.equal(reopened.workstream.lifecycle, "active");
  }).pipe(Effect.provide(Agent.layer.pipe(Layer.provideMerge(fixture)))),
);

it.effect("an agent's Workstream edit never undoes an owner's edit saved at the same moment", () =>
  Effect.gen(function* () {
    const service = yield* Personal.PersonalWorkstreams;
    const open = w("agent-race");
    yield* service.put(open);
    const renamed = P.editPersonalWorkstream(
      open,
      { name: "Renamed by the owner" },
      "2026-01-02T00:00:00.000Z",
      "owner-window",
    );
    const racing = Layer.succeed(
      Personal.PersonalWorkstreams,
      Personal.PersonalWorkstreams.of({
        ...service,
        // The owner's rename lands after the agent read the Workstream and before it writes.
        readDefinitions: (ids) =>
          service.readDefinitions(ids).pipe(Effect.tap(() => service.put(renamed, open))),
      }),
    );
    yield* TestClock.setTime(Date.parse("2026-01-03T00:00:00.000Z"));
    const rejected = yield* Agent.AgentWorkstreams.pipe(
      Effect.flatMap((agent) => agent.update({ id: open.id, color: "#112233" })),
      Effect.flip,
      Effect.provide(Agent.layer.pipe(Layer.provide(racing))),
    );
    assert.equal(rejected.code, "precondition_failed");
    assert.deepEqual((yield* service.readDefinitions([open.id]))[0], renamed);
  }).pipe(Effect.provide(fixture)),
);

it.effect("two subscribers receive a consistent initial snapshot and committed invalidation", () =>
  Effect.gen(function* () {
    const s = yield* Personal.PersonalWorkstreams;
    const ready1 = yield* Deferred.make<void>();
    const ready2 = yield* Deferred.make<void>();
    const watch = (ready: Deferred.Deferred<void>) =>
      s.changes.pipe(
        Stream.tap(() => Deferred.succeed(ready, undefined)),
        Stream.take(2),
        Stream.runCollect,
      );
    const f1 = yield* watch(ready1).pipe(Effect.forkChild);
    const f2 = yield* watch(ready2).pipe(Effect.forkChild);
    yield* Deferred.await(ready1);
    yield* Deferred.await(ready2);
    yield* s.put(w("observe"));
    const a = yield* Fiber.join(f1);
    const b = yield* Fiber.join(f2);
    assert.equal(a.length, 2);
    assert.deepEqual(a, b);
    assert.equal(a[0]?.sequence, 0);
    assert.equal(a[1]?.sequence, 1);
    assert.equal(a[1]?.workstreams[0]?.id, "observe");
  }).pipe(Effect.provide(fixture)),
);

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeAssignmentResult = Schema.decodeUnknownEffect(assignmentResult);
const stage = Effect.fn("test.stagePersonalImport")(function* (
  changes: Record<string, unknown> = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const config = yield* Config.ServerConfig;
  const file = {
    schema: "jones.workstreams-personal-import/v1",
    importId: "synthetic-import",
    targetEnvironmentId: environmentId,
    workstreams: [w("imported")],
    assignments: [{ threadId, workstreamId: "imported" }],
    ...changes,
  };
  yield* fs.makeDirectory(`${config.baseDir}/workstreams`, { recursive: true });
  yield* fs.writeFileString(
    `${config.baseDir}/workstreams/personal-import.v1.json`,
    yield* encodeJson(file),
  );
});
it.effect(
  "startup import commits marker atomically, replays once and rejects changed bytes; legacy data stays intact",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE workstreams_native_preserved(value TEXT)`;
      yield* sql`INSERT INTO workstreams_native_preserved VALUES('synthetic retained ciphertext')`;
      yield* stage();
      const first = yield* fresh;
      const snapshot = yield* first.snapshot();
      assert.equal(snapshot.importIssue, null);
      assert.equal(snapshot.assignments[0]?.revision, 1);
      const restarted = yield* fresh;
      assert.deepEqual(yield* restarted.snapshot(), snapshot);
      yield* stage({ workstreams: [{ ...w("imported"), name: "changed bytes" }] });
      const changed = yield* fresh;
      assert.equal((yield* changed.snapshot()).importIssue?.reason, "content_mismatch");
      assert.equal((yield* changed.readThread(threadId)).workstream?.name, "imported");
      assert.deepEqual(yield* sql`SELECT * FROM workstreams_native_preserved`, [
        { value: "synthetic retained ciphertext" },
      ]);
    }).pipe(Effect.provide(dependencies)),
);

it.effect.each(["wrong_environment", "thread_not_found", "conflict", "invalid_file"] as const)(
  "startup import %s rolls back definition and marker",
  (reason) =>
    Effect.gen(function* () {
      if (reason === "wrong_environment") yield* stage({ targetEnvironmentId: "another-server" });
      if (reason === "thread_not_found")
        yield* stage({ assignments: [{ threadId: "missing-thread", workstreamId: "imported" }] });
      if (reason === "conflict") {
        const s = yield* fresh;
        yield* s.assign({ threadId, workstream: w("other"), expectedRevision: 0 });
        yield* stage();
      }
      if (reason === "invalid_file") {
        const fs = yield* FileSystem.FileSystem;
        const config = yield* Config.ServerConfig;
        yield* fs.makeDirectory(`${config.baseDir}/workstreams`, { recursive: true });
        yield* fs.writeFileString(
          `${config.baseDir}/workstreams/personal-import.v1.json`,
          "invalid",
        );
      }
      const s = yield* fresh;
      assert.equal((yield* s.snapshot()).importIssue?.reason, reason);
      assert.equal((yield* s.readDefinitions(["imported"])).length, 0);
      const sql = yield* SqlClient.SqlClient;
      assert.equal(
        (yield* sql`SELECT * FROM jones_personal_workstream_meta WHERE key LIKE 'import:%'`).length,
        0,
      );
    }).pipe(Effect.provide(dependencies)),
);

it.effect(
  "startup with unreachable legacy activation never opens activation or changes its bytes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const config = yield* Config.ServerConfig;
      const path = `${config.baseDir}/workstreams/activation.env`;
      yield* fs.makeDirectory(`${config.baseDir}/workstreams`, { recursive: true });
      yield* fs.writeFileString(path, "REGISTRY_URL=https://unreachable.invalid\n");
      const opened: string[] = [];
      const observed = {
        ...fs,
        readFileString: (
          p: string,
          ...rest: Parameters<typeof fs.readFileString> extends [string, ...infer R] ? R : never
        ) => {
          opened.push(p);
          return fs.readFileString(p, ...rest);
        },
        readFile: (p: string) => {
          opened.push(p);
          return fs.readFile(p);
        },
      };
      const s = yield* fresh.pipe(Effect.provideService(FileSystem.FileSystem, observed));
      yield* s.put(w("startup"));
      assert.equal(opened.includes(path), false);
      assert.equal(yield* fs.readFileString(path), "REGISTRY_URL=https://unreachable.invalid\n");
    }).pipe(Effect.provide(dependencies)),
);

it.effect("request cancellation after commit still publishes to a waiting subscriber", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const committed = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let pause = false;
    // Keep the real transaction and disk writes; pause only the return across the commit boundary.
    const observed = new Proxy(sql, {
      get(target, key) {
        if (key !== "withTransaction") return Reflect.get(target, key);
        return <A, E, R>(body: Effect.Effect<A, E, R>) =>
          sql
            .withTransaction(body)
            .pipe(
              Effect.tap(() =>
                pause
                  ? Deferred.succeed(committed, undefined).pipe(
                      Effect.andThen(Deferred.await(release)),
                    )
                  : Effect.void,
              ),
            );
      },
    });
    const s = yield* fresh.pipe(Effect.provideService(SqlClient.SqlClient, observed));
    const ready = yield* Deferred.make<void>();
    const subscriber = yield* s.changes.pipe(
      Stream.tap(() => Deferred.succeed(ready, undefined)),
      Stream.take(2),
      Stream.runCollect,
      Effect.forkChild,
    );
    yield* Deferred.await(ready);
    pause = true;
    const request = yield* s.put(w("cancelled-request")).pipe(Effect.forkChild);
    yield* Deferred.await(committed);
    // Synchronously request interruption while the committed writer is held at the barrier.
    yield* Effect.sync(() => request.interruptUnsafe());
    pause = false;
    yield* Deferred.succeed(release, undefined);
    assert.isTrue(Exit.isFailure(yield* Fiber.await(request)));
    const snapshots = yield* Fiber.join(subscriber);
    assert.equal(snapshots[1]?.workstreams[0]?.id, "cancelled-request");
    assert.equal(snapshots[1]?.sequence, 1);
  }).pipe(Effect.provide(dependencies)),
);

it.effect(
  "storage failure during import rolls back carried definition, assignments and digest marker",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TRIGGER synthetic_import_failure BEFORE INSERT ON jones_personal_workstream_meta WHEN NEW.key LIKE 'import:%' BEGIN SELECT RAISE(ABORT,'synthetic failure'); END`;
      yield* stage();
      const s = yield* fresh;
      assert.equal((yield* s.readDefinitions()).length, 0);
      assert.equal((yield* s.readThread(threadId)).assignment.revision, 0);
      assert.equal(
        (yield* sql`SELECT * FROM jones_personal_workstream_meta WHERE key LIKE 'import:%'`).length,
        0,
      );
      yield* sql`DROP TRIGGER synthetic_import_failure`;
      const retry = yield* fresh;
      assert.equal((yield* retry.snapshot()).importIssue, null);
      assert.equal((yield* retry.readThread(threadId)).assignment.revision, 1);
    }).pipe(Effect.provide(dependencies)),
);

it.effect(
  "definitions, null assignment revisions, sequence and import marker survive closing and reopening SQLite",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "personal-disk-restart-" });
      const open = () => NodeSqliteClient.layer({ filename: `${dir}/personal.sqlite` });
      const setup = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT PRIMARY KEY, deleted_at TEXT, title TEXT NOT NULL DEFAULT 'Historical conversation', payload_json TEXT NOT NULL DEFAULT '{}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id) VALUES(${threadId})`;
        yield* migration;
        yield* lifecycleMigration;
        yield* snoozeMigration;
        yield* nameIconMigration;
        yield* fleetMigration;
        yield* routedUnseenMigration;
        yield* descriptionsMigration;
        yield* stage();
        const s = yield* fresh;
        yield* s.assign({ threadId, workstream: null, expectedRevision: 1 });
        const snoozed = {
          ...w("snoozed"),
          snoozedAt: "2026-01-01T13:00:00.000Z",
          snoozedUntil: "2026-01-01T14:00:00.000Z",
        };
        yield* s.put(snoozed);
        yield* s.put({ ...w("snoozed"), name: "Renamed by older client", rev: 2 });
        return yield* s.snapshot();
      });
      const snapshot = yield* setup.pipe(Effect.provide(open()), Effect.scoped);
      const after = yield* Effect.gen(function* () {
        const s = yield* fresh;
        return yield* s.snapshot();
      }).pipe(Effect.provide(open()), Effect.scoped);
      assert.deepEqual(after, snapshot);
      const snoozed = after.workstreams.find((item) => item.id === "snoozed");
      assert.equal(snoozed?.name, "Renamed by older client");
      assert.equal(snoozed?.snoozedUntil, "2026-01-01T14:00:00.000Z");
      assert.equal(after.assignments[0]?.revision, 2);
      assert.equal(after.assignments[0]?.workstreamId, null);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Config.ServerConfig.layerTest(process.cwd(), { prefix: "personal-restart-config-" }),
          Layer.succeed(Environment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(environmentId),
          }),
        ).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
      ),
    ),
);

it.effect("concurrent creates use one stable id and never overwrite an existing definition", () =>
  Effect.gen(function* () {
    const s = yield* Personal.PersonalWorkstreams;
    const results = yield* Effect.all(
      [s.create({ id: "stable", name: "stable" }), s.create({ id: "stable", name: "stable" })],
      { concurrency: 2 },
    );
    assert.deepEqual(results.map((r) => r.outcome).sort(), ["already_satisfied", "applied"]);
    assert.equal((yield* s.snapshot()).sequence, 1);
    const before = yield* s.snapshot();
    assert.equal((yield* s.create({ id: "stable", name: "different" })).outcome, "superseded");
    assert.deepEqual(yield* s.snapshot(), before);
    yield* s.put({ ...w("put-race"), rev: 10 });
    yield* Effect.all(
      [
        s.create({ id: "put-race", name: "stale create" }),
        s.put({ ...w("put-race"), rev: 11, name: "newer put" }),
      ],
      { concurrency: 2 },
    );
    assert.equal((yield* s.readDefinitions(["put-race"]))[0]?.name, "newer put");
    yield* s.put(P.deletePersonalWorkstream(w("stable"), "2026-02-01T00:00:00.000Z", "fixture"));
    assert.equal(
      (yield* s.create({ id: "stable", name: "resurrect" }).pipe(Effect.flip)).code,
      "workstream_deleted",
    );
  }).pipe(Effect.provide(fixture)),
);

const scope: Invocation.McpInvocationScope = {
  environmentId,
  thread: undefined,
  client: { sessionId: "synthetic", label: "test", access: "full-access" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "synthetic",
};
const toolkit = WorkstreamToolkit.pipe(
  Effect.provide(Access.HandlersLayer.layer(handlers).pipe(Layer.provide(Agent.layer))),
);
const threads = Layer.mock(ThreadManagementService)({ getThreadShell: () => Effect.succeed(null) });

it.effect("MCP catalog creates, assigns and reads without a UI; read-only writes are refused", () =>
  Effect.gen(function* () {
    const tools = yield* toolkit;
    const created = yield* tools
      .handle("t3_workstream_create", { id: "agent-created", name: "Synthetic agent" })
      .pipe(Stream.unwrap, Stream.runCollect);
    assert.equal(created.at(-1)?.isFailure, false);
    const assigned = yield* tools
      .handle("t3_thread_workstream_set", {
        threadId,
        workstreamId: "agent-created",
        expectedRevision: 0,
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    assert.equal(assigned.at(-1)?.isFailure, false);
    const workstreams = yield* Personal.PersonalWorkstreams;
    assert.deepEqual(
      (yield* workstreams.snapshot()).routedUnseen?.map((arrival) => [
        arrival.threadId,
        arrival.workstreamId,
        arrival.revision,
      ]),
      [[threadId, "agent-created", 1]],
    );
    const read = yield* tools
      .handle("t3_thread_workstream_read", { threadId })
      .pipe(Stream.unwrap, Stream.runCollect);
    const last = read.at(-1);
    assert.ok(last);
    if (last.isFailure) return yield* Effect.die("MCP read failed");
    const decoded = yield* decodeAssignmentResult(last.result);
    assert.equal(decoded.workstreamName, "Synthetic agent");
    assert.equal(decoded.revision, 1);
    const refused = yield* tools
      .handle("t3_workstream_create", { id: "forbidden", name: "Forbidden" })
      .pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.provideService(Invocation.McpInvocationContext, {
          ...scope,
          client: { ...scope.client!, access: "read-only" },
        }),
      );
    assert.equal(refused.at(-1)?.isFailure, true);
    assert.equal(
      (yield* (yield* Personal.PersonalWorkstreams).readDefinitions(["forbidden"])).length,
      0,
    );
  }).pipe(
    Effect.provideService(Invocation.McpInvocationContext, scope),
    Effect.provide(Layer.merge(threads, fixture)),
  ),
);

it.effect(
  "forwarded assignment carries the sender definition and preserves explicit target; unknown target fails",
  () =>
    Effect.gen(function* () {
      const s = yield* Personal.PersonalWorkstreams;
      yield* s.put(w("carried"));
      const received: Array<{ environmentId: string; params: unknown }> = [];
      const forwarding = Layer.mock(PeerForwarding.PeerForwarding)({
        call: ((_scope: unknown, _tool: unknown, target: string, params: unknown) => {
          received.push({ environmentId: target, params });
          return Effect.fail(
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Unknown linked target.",
            }),
          );
        }) as PeerForwarding.PeerForwarding["Service"]["call"],
      });
      const tools = yield* toolkit.pipe(Effect.provide(forwarding));
      const remote = EnvironmentId.make("synthetic-peer");
      const r = yield* tools
        .handle("t3_thread_workstream_set", {
          environmentId: remote,
          threadId,
          workstreamId: "carried",
          expectedRevision: 0,
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      assert.equal(r.at(-1)?.isFailure, true);
      assert.equal(received[0]?.environmentId, remote);
      assert.deepEqual(received[0]?.params, {
        environmentId: remote,
        threadId,
        workstreamId: "carried",
        expectedRevision: 0,
        workstream: w("carried"),
      });
    }).pipe(
      Effect.provideService(Invocation.McpInvocationContext, scope),
      Effect.provide(Layer.merge(threads, fixture)),
    ),
);

it.effect("sparse null rows survive unassignment and snapshots omit deleted upstream threads", () =>
  Effect.gen(function* () {
    const s = yield* Personal.PersonalWorkstreams;
    assert.deepEqual((yield* s.snapshot()).assignments, []);
    assert.deepEqual((yield* s.readThread(threadId)).assignment, {
      threadId,
      workstreamId: null,
      revision: 0,
      updatedAt: null,
    });
    yield* s.assign({ threadId, workstream: w("sparse"), expectedRevision: 0 });
    yield* s.assign({ threadId, workstream: null, expectedRevision: 1 });
    assert.equal((yield* s.snapshot()).assignments[0]?.revision, 2);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id=${threadId}`;
    assert.deepEqual((yield* s.snapshot()).assignments, []);
    assert.equal((yield* s.readThread(threadId).pipe(Effect.flip)).code, "thread_not_found");
    assert.equal((yield* sql`SELECT * FROM jones_personal_workstream_assignments`).length, 1);
  }).pipe(Effect.provide(fixture)),
);

it.effect("a slow subscriber coalesces commits and reads the latest full snapshot", () =>
  Effect.gen(function* () {
    const s = yield* Personal.PersonalWorkstreams;
    const ready = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const subscriber = yield* s.changes.pipe(
      Stream.tap((frame) =>
        frame.sequence === 0
          ? Deferred.succeed(ready, undefined).pipe(Effect.andThen(Deferred.await(release)))
          : Effect.void,
      ),
      Stream.take(2),
      Stream.runCollect,
      Effect.forkChild,
    );
    yield* Deferred.await(ready);
    yield* s.put(w("one"));
    yield* s.put(w("two"));
    yield* s.put(w("three"));
    yield* Deferred.succeed(release, undefined);
    const frames = yield* Fiber.join(subscriber);
    assert.equal(frames[1]?.sequence, 3);
    assert.equal(frames[1]?.workstreams.length, 3);
  }).pipe(Effect.provide(fixture)),
);

it.effect("a carried tombstone rejected by assign cannot clear any existing assignment", () =>
  Effect.gen(function* () {
    const s = yield* Personal.PersonalWorkstreams;
    const definition = w("atomic-delete");
    yield* s.assign({ threadId, workstream: definition, expectedRevision: 0 });
    const before = yield* s.snapshot();
    const tombstone = P.deletePersonalWorkstream(definition, "2026-02-01T00:00:00.000Z", "fixture");
    assert.equal(
      (yield* s.assign({ threadId, workstream: tombstone, expectedRevision: 1 }).pipe(Effect.flip))
        .code,
      "workstream_deleted",
    );
    assert.deepEqual(yield* s.snapshot(), before);
  }).pipe(Effect.provide(fixture)),
);

it.effect("preserves descriptions and explicit clears through legacy writes and reloads", () =>
  Effect.gen(function* () {
    const service = yield* Personal.PersonalWorkstreams;
    const sql = yield* SqlClient.SqlClient;
    const { workstream: named } = yield* service.create({
      id: "described",
      name: "Description",
      description: "  Operations and routing  ",
    });
    assert.equal(named.description, "Operations and routing");
    const legacy = P.withoutPersonalWorkstreamDescription(named);
    const edited = P.editPersonalWorkstream(
      legacy,
      { name: "New name" },
      named.updatedAt,
      "legacy",
    );
    const updated = yield* service.put(edited, legacy);
    assert.equal(updated.workstream.description, named.description);
    const cleared = P.editPersonalWorkstream(
      updated.workstream,
      { description: "  " },
      named.updatedAt,
      "new",
    );
    yield* service.put(cleared);
    assert.equal((yield* sql`SELECT 1 FROM jones_workstream_descriptions`).length, 0);
    const reloaded = yield* fresh;
    const observed = (yield* reloaded.readDefinitions())[0]!;
    assert.equal(observed.description, null);
    const offline = P.editPersonalWorkstream(
      P.withoutPersonalWorkstreamDescription(cleared),
      { name: "Offline" },
      named.updatedAt,
      "legacy",
    );
    assert.equal((yield* reloaded.put(offline)).workstream.description, null);
    assert.equal((yield* reloaded.put(named)).workstream.description, null);
    const failure = yield* service
      .create({
        id: "oversize",
        name: "Oversize",
        description: "x".repeat(201),
      })
      .pipe(Effect.flip);
    assert.equal(failure.code, "invalid_request");
    yield* reloaded.put(P.deletePersonalWorkstream(offline, named.updatedAt, "new"));
    assert.deepEqual(
      yield* sql`SELECT key FROM jones_personal_workstream_meta WHERE key LIKE 'description-clear:%'`,
      [],
    );
  }).pipe(Effect.provide(fixture)),
);

// Sidebar profiles, on a fully migrated database.
const now = "2026-12-23T12:00:00.000Z";

const profilesDatabase = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runUpstreamMigrations();
    yield* runJonesMigrations();
    yield* sql`INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, deleted_at, payload_json
    ) VALUES (${threadId}, 'project-1', 'Synthetic', 'codex', 'full-access', 'default',
      ${now}, ${now}, NULL, '{}')`;
  }),
).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
const profilesDependencies = Layer.mergeAll(
  profilesDatabase,
  Config.ServerConfig.layerTest(process.cwd(), { prefix: "sidebar-profiles-test-" }),
  Layer.succeed(Environment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(environmentId),
  }),
).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)));
const profilesFixture = SidebarProfiles.layer.pipe(
  Layer.provideMerge(Personal.layer),
  Layer.provideMerge(SidebarProfileChanges.layer),
  Layer.provideMerge(profilesDependencies),
);

// Production constructs the sink before the sidebar profile service.
const profilesAfterEventSink = SidebarProfiles.layer.pipe(
  Layer.provideMerge(Personal.layer),
  Layer.provideMerge(
    EventSink.layer.pipe(Layer.provideMerge(Layer.merge(EventStore.layer, ProjectionStore.layer))),
  ),
  Layer.provideMerge(SidebarProfileChanges.layer),
  Layer.provideMerge(profilesDependencies),
);

const profile = (
  id: string,
  patch: Partial<Profile.SidebarProfile> = {},
): Profile.SidebarProfile => ({
  id,
  name: id,
  color: null,
  orderKey: "n",
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
  rev: 1,
  origin: "client-a",
  ...patch,
});
const workstreamMember = (id: string, profileId: string | null, rev = 1) =>
  ({ kind: "workstream", id, profileId, updatedAt: now, rev, origin: "client-a" }) as const;
const threadMember = (id: ThreadId, profileId: string | null, rev = 1) =>
  ({ kind: "thread", id, profileId, updatedAt: now, rev, origin: "client-a" }) as const;
const workstream = (id: string) =>
  P.newPersonalWorkstream({ id, name: id, orderKey: "n", now, origin: "client-a" });

it.effect(
  "commits and publishes inherited profiles for forks, agent launches and first plan runs",
  () =>
    Effect.gen(function* () {
      const profiles = yield* SidebarProfiles.SidebarProfiles;
      const personal = yield* Personal.PersonalWorkstreams;
      const sink = yield* EventSink.EventSinkV2;
      const at = DateTime.makeUnsafe(now);
      const birth = (id: ThreadId, patch: Partial<OrchestrationV2AppThread> = {}) => {
        const event = threadCreated(id, at, null);
        if (event.type !== "thread.created") throw new Error("Expected a thread birth fixture");
        return { ...event, payload: { ...event.payload, ...patch } };
      };
      const source = ThreadId.make("profile-source");
      const fork = ThreadId.make("profile-fork");
      const agent = ThreadId.make("profile-agent");
      const plan = ThreadId.make("profile-plan");
      const overridden = ThreadId.make("profile-overridden");
      const peer = ThreadId.make("profile-peer");
      yield* sink.write({ events: [birth(source), birth(plan), birth(overridden)] });
      yield* personal.assign({
        threadId: source,
        workstream: workstream("release"),
        expectedRevision: 0,
      });
      yield* profiles.put({
        profiles: [profile("work"), profile("home")],
        memberships: [
          workstreamMember("release", "work"),
          threadMember(threadId, "home"),
          threadMember(overridden, null),
        ],
      });

      const watching = yield* Deferred.make<void>();
      const published = yield* profiles.changes.pipe(
        Stream.tap(() => Deferred.succeed(watching, undefined)),
        Stream.drop(1),
        Stream.runHead,
        Effect.timeoutOption("1 second"),
        Effect.forkChild,
      );
      yield* Deferred.await(watching);
      yield* sink.write({
        events: [
          birth(fork, {
            lineage: { parentThreadId: source, relationshipToParent: "fork", rootThreadId: source },
          }),
        ],
      });
      const inherited = (yield* profiles.snapshot).memberships.find(({ id }) => id === fork);
      assert.equal(inherited?.profileId, "work");
      yield* TestClock.adjust("1 second");
      const delivered = Option.flatten(yield* Fiber.join(published));
      assert.isTrue(Option.isSome(delivered), "the committed fork notified the profile subscriber");
      assert.deepInclude(Option.getOrThrow(delivered).memberships, inherited);

      yield* sink.write({
        events: [
          birth(agent, { createdBy: "agent", creationSource: "mcp", launchedFrom: { threadId } }),
          birth(peer, {
            createdBy: "agent",
            creationSource: "mcp",
            launchedFrom: {
              threadId,
              environmentId: EnvironmentId.make("profile-peer-environment"),
            },
          }),
        ],
      });
      for (const target of [plan, overridden]) {
        const provider = ProviderThreadId.make(`profile-provider:${target}`);
        const run = runUpdated({
          ...makeRun({
            threadId: target,
            providerThreadId: provider,
            id: RunId.make(`profile-run:${target}`),
            ordinal: 1,
            status: "queued",
            rootNodeId: null,
            activeAttemptId: null,
            now: at,
          }),
          sourcePlanRef: { threadId, planId: PlanId.make("source-plan") },
        });
        if (run.type !== "run.updated") throw new Error("Expected a run fixture");
        yield* sink.write({
          events: [providerThreadUpdated(target, provider, at), { ...run, type: "run.created" }],
        });
      }
      const snapshot = yield* profiles.snapshot;
      const byThread = new Map(
        snapshot.memberships
          .filter(({ kind }) => kind === "thread")
          .map(({ id, profileId }) => [id, profileId]),
      );
      assert.equal(byThread.get(agent), "home");
      assert.equal(byThread.get(plan), "home");
      assert.equal(byThread.get(overridden), null);
      assert.isFalse(byThread.has(peer));
      assert.equal((yield* personal.readThread(fork)).assignment.workstreamId, null);
    }).pipe(Effect.provide(profilesAfterEventSink)),
);

const inheritedFork = (id: ThreadId) => {
  const birth = threadCreated(id, DateTime.makeUnsafe(now), null);
  if (birth.type !== "thread.created") throw new Error("Expected a thread birth fixture");
  return {
    ...birth,
    payload: {
      ...birth.payload,
      lineage: {
        relationshipToParent: "fork" as const,
        parentThreadId: threadId,
        rootThreadId: threadId,
      },
    },
  };
};

it.effect("publishes an inherited profile while another transaction owns the SQLite writer", () =>
  Effect.gen(function* () {
    const fork = ThreadId.make("profile-fork-with-overlapping-writer");
    const publishing = yield* Deferred.make<void>();
    const resumePublish = yield* Deferred.make<void>();
    const holdingWriter = yield* Deferred.make<void>();
    const releaseWriter = yield* Deferred.make<void>();
    const published = yield* Deferred.make<void>();
    const gatedStore = Layer.effect(
      EventStore.EventStoreV2,
      Effect.gen(function* () {
        const store = yield* EventStore.EventStoreV2;
        return EventStore.EventStoreV2.of({
          ...store,
          publishCommitted: (events) =>
            (events.some((row) => "event" in row && row.event.threadId === fork)
              ? Deferred.succeed(publishing, undefined).pipe(
                  Effect.andThen(Deferred.await(resumePublish)),
                )
              : Effect.void
            ).pipe(Effect.andThen(store.publishCommitted(events))),
        });
      }),
    ).pipe(Layer.provide(EventStore.layer));
    const connectedSink = EventSink.layer.pipe(
      Layer.provideMerge(Layer.merge(gatedStore, ProjectionStore.layer)),
      Layer.provideMerge(profilesFixture),
    );

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const profiles = yield* SidebarProfiles.SidebarProfiles;
      const sink = yield* EventSink.EventSinkV2;
      yield* profiles.put({
        profiles: [profile("work")],
        memberships: [threadMember(threadId, "work")],
      });
      const first = yield* sink.write({ events: [inheritedFork(fork)] }).pipe(
        Effect.tap(() => Deferred.succeed(published, undefined)),
        Effect.forkChild,
      );
      yield* Deferred.await(publishing);
      const next = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`UPDATE jones_sidebar_profiles SET name = 'Concurrent edit' WHERE id = 'work'`;
            yield* Deferred.succeed(holdingWriter, undefined);
            yield* Deferred.await(releaseWriter);
          }),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(holdingWriter);

      const finishedWhileWriterHeld = yield* Deferred.await(published).pipe(
        Effect.timeoutOption("1 second"),
        Effect.forkChild,
      );
      yield* Deferred.succeed(resumePublish, undefined);
      yield* TestClock.adjust("1 second");
      const result = yield* Fiber.join(finishedWhileWriterHeld);
      // Always release the writer before checking, so a failing implementation can drain.
      yield* Deferred.succeed(releaseWriter, undefined);
      yield* Fiber.join(next);
      yield* Fiber.join(first);

      assert.isTrue(Option.isSome(result), "profile notification did not need the SQLite writer");
      const snapshot = yield* profiles.snapshot;
      assert.equal(snapshot.memberships.find(({ id }) => id === fork)?.profileId, "work");
      assert.equal(snapshot.profiles.find(({ id }) => id === "work")?.name, "Concurrent edit");
    }).pipe(Effect.provide(connectedSink));
  }),
);

it.effect.each([
  { choice: "assignment to another profile", profileId: "home" },
  { choice: "clear", profileId: null },
])("accepts a concurrent first explicit $choice after inheriting", ({ profileId }) =>
  Effect.gen(function* () {
    const profiles = yield* SidebarProfiles.SidebarProfiles;
    const sink = yield* EventSink.EventSinkV2;
    const fork = ThreadId.make("profile-fork-with-explicit-choice");
    yield* profiles.put({
      profiles: [profile("work"), profile("home")],
      memberships: [threadMember(threadId, "work")],
    });
    yield* sink.write({ events: [inheritedFork(fork)] });

    // This client chose before it saw the inherited revision, with an older clock.
    const explicit = { ...threadMember(fork, profileId), updatedAt: "2026-12-23T11:59:59.000Z" };
    const result = yield* profiles.put({ profiles: [], memberships: [explicit] });
    assert.deepEqual(
      result.snapshot.memberships.find(({ id }) => id === fork),
      explicit,
    );
  }).pipe(Effect.provide(profilesAfterEventSink)),
);

it.effect("keeps profiles and members in the database for the next server start", () =>
  Effect.gen(function* () {
    const service = yield* SidebarProfiles.SidebarProfiles;
    yield* service.put({
      profiles: [profile("work", { color: "#3366FF" }), profile("home", { orderKey: "t" })],
      memberships: [workstreamMember("billing", "work"), threadMember(threadId, "home")],
    });
    const reopened = yield* SidebarProfiles.SidebarProfiles.pipe(
      Effect.provide(Layer.fresh(SidebarProfiles.layer)),
    );
    const snapshot = yield* reopened.snapshot;
    assert.equal(snapshot.environmentId, environmentId);
    assert.deepEqual(
      snapshot.profiles.map(({ id, color }) => [id, color]),
      [
        ["work", "#3366FF"],
        ["home", null],
      ],
    );
    assert.deepEqual(
      snapshot.memberships.map(({ kind, id, profileId }) => [kind, id, profileId]),
      [
        ["thread", threadId, "home"],
        ["workstream", "billing", "work"],
      ],
    );
  }).pipe(Effect.scoped, Effect.provide(profilesFixture)),
);

it.effect("keeps the newest copy of each record whatever order copies arrive in", () =>
  Effect.gen(function* () {
    const service = yield* SidebarProfiles.SidebarProfiles;
    yield* service.put({
      profiles: [profile("work", { name: "Work", rev: 2 })],
      memberships: [workstreamMember("billing", null, 3)],
    });
    const before = yield* service.snapshot;
    const stale = yield* service.put({
      profiles: [profile("work", { name: "Old name" })],
      memberships: [workstreamMember("billing", "work", 2)],
    });
    assert.deepEqual(stale.snapshot, before);

    yield* service.put({ profiles: [profile("work", { deletedAt: now })], memberships: [] });
    const revived = yield* service.put({
      profiles: [profile("work", { rev: 9 })],
      memberships: [],
    });
    assert.equal(revived.snapshot.profiles[0]?.deletedAt, now);
  }).pipe(Effect.scoped, Effect.provide(profilesFixture)),
);

it.effect("saves the rest of a write when a thread is not on this server", () =>
  Effect.gen(function* () {
    const service = yield* SidebarProfiles.SidebarProfiles;
    const sql = yield* SqlClient.SqlClient;
    const elsewhere = ThreadId.make("elsewhere");
    const result = yield* service.put({
      profiles: [profile("work")],
      memberships: [threadMember(elsewhere, "work"), threadMember(threadId, "work")],
    });
    assert.deepEqual(result.missingThreadIds, [elsewhere]);
    assert.deepEqual(
      result.snapshot.memberships.map((member) => member.id),
      [threadId],
    );
    yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${now}`;
    assert.deepEqual((yield* service.snapshot).memberships, []);
  }).pipe(Effect.scoped, Effect.provide(profilesFixture)),
);

it.effect("keeps a thread in its profile when it leaves the Workstream or that is deleted", () =>
  Effect.gen(function* () {
    const service = yield* SidebarProfiles.SidebarProfiles;
    const personal = yield* Personal.PersonalWorkstreams;
    yield* personal.put(workstream("billing"));
    yield* personal.put(workstream("house"));
    yield* service.put({
      profiles: [profile("work"), profile("home")],
      memberships: [
        workstreamMember("billing", "work"),
        workstreamMember("house", "home"),
        threadMember(threadId, "home", 4),
      ],
    });
    const membership = service.snapshot.pipe(
      Effect.map((snapshot) => snapshot.memberships.find((member) => member.kind === "thread")),
    );
    const first = yield* personal.assign({
      threadId,
      workstream: workstream("billing"),
      expectedRevision: 0,
    });
    assert.equal((yield* membership)?.profileId, "home");

    // Clients learn about it although no profile write happened.
    const next = yield* service.changes.pipe(
      Stream.filter((snapshot) =>
        snapshot.memberships.some((member) => member.kind === "thread" && member.rev === 5),
      ),
      Stream.runHead,
      Effect.forkScoped({ startImmediately: true }),
    );
    const second = yield* personal.assign({
      threadId,
      workstream: null,
      expectedRevision: first.assignment.revision,
    });
    yield* Fiber.join(next);
    assert.equal((yield* membership)?.profileId, "work");

    yield* personal.assign({
      threadId,
      workstream: workstream("house"),
      expectedRevision: second.assignment.revision,
    });
    yield* personal.put({ ...workstream("house"), deletedAt: now, rev: 2 });
    assert.equal((yield* membership)?.profileId, "home");
  }).pipe(Effect.scoped, Effect.provide(profilesFixture)),
);

it.effect("leaves the thread's own profile alone when its Workstream had none", () =>
  Effect.gen(function* () {
    const service = yield* SidebarProfiles.SidebarProfiles;
    const personal = yield* Personal.PersonalWorkstreams;
    yield* personal.put(workstream("loose"));
    yield* service.put({
      profiles: [profile("home")],
      memberships: [threadMember(threadId, "home")],
    });
    const assigned = yield* personal.assign({
      threadId,
      workstream: workstream("loose"),
      expectedRevision: 0,
    });
    yield* personal.assign({
      threadId,
      workstream: null,
      expectedRevision: assigned.assignment.revision,
    });
    const [member] = (yield* service.snapshot).memberships;
    assert.deepEqual([member?.profileId, member?.rev], ["home", 1]);
  }).pipe(Effect.scoped, Effect.provide(profilesFixture)),
);

it.effect("answers with a plain error where profile storage is not installed", () =>
  Effect.gen(function* () {
    const handlers = yield* sidebarProfilesRpcHandlers();
    const error = yield* handlers["sidebarProfiles.put"]({ profiles: [], memberships: [] }).pipe(
      Effect.flip,
    );
    assert.equal(error.code, "storage_unavailable");
  }),
);

it.effect(
  "reads batch thread memberships in one query, separating unassigned from missing or deleted threads",
  () =>
    Effect.gen(function* () {
      const service = yield* Personal.PersonalWorkstreams;
      const sql = yield* SqlClient.SqlClient;
      const unassignedId = ThreadId.make("unassigned-thread");
      const deletedId = ThreadId.make("deleted-thread");
      const missingId = ThreadId.make("missing-thread");
      yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id, deleted_at)
        VALUES (${unassignedId}, NULL), (${deletedId}, '2026-01-02T00:00:00.000Z')`;
      const group = w("batch-group");
      yield* service.put(group);
      yield* service.assign({ threadId, workstream: group, expectedRevision: 0 });
      // Also verify an assignment on a deleted thread is still omitted.
      yield* sql`INSERT INTO jones_personal_workstream_assignments(thread_id, workstream_id, revision, updated_at)
        VALUES (${deletedId}, ${group.id}, 2, '2026-01-01T00:00:00.000Z')`;

      assert.equal((yield* service.readThreadMemberships([])).size, 0);
      const batch = yield* service.readThreadMemberships([
        threadId,
        unassignedId,
        deletedId,
        missingId,
        threadId,
      ]);
      assert.deepEqual(Array.from(batch.entries()), [
        [threadId, { workstreamId: group.id, name: group.name, revision: 1 }],
        [unassignedId, null],
      ]);
    }).pipe(Effect.provide(fixture)),
);

it.effect("sidebar profile creation is retryable and a stale delete cannot undo a newer edit", () =>
  Effect.gen(function* () {
    const service = yield* SidebarProfiles.SidebarProfiles;
    const create = { kind: "create", id: "work", name: "Work" } as const;
    const created = yield* Effect.all([service.edit(create), service.edit(create)], {
      concurrency: 2,
    });
    assert.deepEqual(created.map((r) => r.outcome).sort(), ["already_satisfied", "applied"]);
    assert.equal(created[0].sequence, 1);
    assert.deepEqual(created[0].profiles, created[1].profiles);
    assert.equal(
      (yield* service.edit({ ...create, name: "Other" }).pipe(Effect.flip)).code,
      "id_conflict",
    );

    const { sequence } = yield* service.edit({ kind: "create", id: "home", name: "Home" });
    const edit = { kind: "update", id: "home", expectedSequence: sequence } as const;
    const published = yield* service.changes.pipe(
      Stream.filter((s) => s.sequence > sequence),
      Stream.take(1),
      Stream.runCollect,
      Effect.forkScoped({ startImmediately: true }),
    );
    const updated = yield* service.edit({
      ...edit,
      name: "Personal",
      color: "#CC00FF",
      position: 1,
    });
    assert.equal(updated.sequence, sequence + 1);
    assert.deepEqual(yield* Fiber.join(published), [yield* service.snapshot]);
    assert.equal(
      (yield* service.edit({ ...edit, delete: true }).pipe(Effect.flip)).code,
      "precondition_failed",
    );
    const list = yield* service.list;
    assert.deepEqual(
      list.profiles.map((p) => [p.id, p.name, p.color, p.rev]),
      [
        ["home", "Personal", "#CC00FF", 2],
        ["work", "Work", null, 1],
      ],
    );
    yield* service.edit({ ...edit, expectedSequence: list.sequence, delete: true });
    assert.deepEqual(
      (yield* service.list).profiles.map((p) => p.id),
      ["work"],
    );
    assert.equal(
      (yield* service.edit({ ...create, id: "home" }).pipe(Effect.flip)).code,
      "profile_deleted",
    );
  }).pipe(Effect.scoped, Effect.provide(profilesFixture)),
);

it.effect("sidebar membership batches validate every target and follow Workstream ownership", () =>
  Effect.gen(function* () {
    const service = yield* SidebarProfiles.SidebarProfiles;
    const personal = yield* Personal.PersonalWorkstreams;
    yield* personal.put(workstream("billing"));
    const { sequence } = yield* service.edit({ kind: "create", id: "work", name: "Work" });
    const assign = {
      kind: "set",
      profileId: "work",
      expectedSequence: sequence,
      workstreamIds: ["billing"],
      threadIds: [threadId],
    } as const;
    assert.equal(
      (yield* service.edit({ ...assign, profileId: "unknown" }).pipe(Effect.flip)).code,
      "profile_not_found",
    );
    assert.equal(
      (yield* service.edit({ ...assign, workstreamIds: ["missing"] }).pipe(Effect.flip)).code,
      "workstream_not_found",
    );
    const missing = yield* service
      .edit({ ...assign, threadIds: [threadId, ThreadId.make("missing")] })
      .pipe(Effect.flip);
    assert.equal(missing.code, "thread_not_found");
    assert.include(missing.message, "missing");
    assert.deepEqual((yield* service.snapshot).memberships, []);
    const saved = yield* service.edit(assign);
    assert.equal(saved.sequence, sequence + 1);
    const listed = (yield* service.list).profiles[0]!;
    assert.deepEqual(listed.threadIds, [threadId]);
    assert.deepEqual(listed.workstreams, [{ id: "billing", name: "billing" }]);
    assert.equal(
      (yield* service.edit({ ...assign, profileId: null }).pipe(Effect.flip)).code,
      "precondition_failed",
    );
    const cleared = yield* service.edit({
      ...assign,
      expectedSequence: saved.sequence,
      profileId: null,
    });
    assert.deepEqual(
      cleared.memberships.map((m) => [m.profileId, m.rev]),
      [
        [null, 2],
        [null, 2],
      ],
    );
    const restored = yield* service.edit({ ...assign, expectedSequence: cleared.sequence });
    yield* personal.assign({ threadId, workstream: workstream("billing"), expectedRevision: 0 });
    const inherited = yield* service.list;
    assert.deepEqual(inherited.profiles[0]?.threadIds, []);
    assert.deepEqual(inherited.profiles[0]?.workstreams, listed.workstreams);
    const refused = yield* service
      .edit({ ...assign, profileId: null, expectedSequence: restored.sequence })
      .pipe(Effect.flip);
    assert.equal(refused.code, "thread_in_workstream");
    assert.include(refused.message, "Workstream billing");
    assert.include(refused.message, "Workstream's profile decides");
    assert.deepEqual(yield* service.list, inherited);
  }).pipe(Effect.scoped, Effect.provide(profilesFixture)),
);

it.effect(
  "profile MCP reads allow read-only clients, and mixed writes respect the shared link fence",
  () =>
    Effect.gen(function* () {
      const forwarded: unknown[] = [];
      const forwarding = Layer.mock(PeerForwarding.PeerForwarding)({
        call: (_scope, tool, target, params) => {
          forwarded.push([tool.name, target, params]);
          return Effect.fail(
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Peer offline.",
            }),
          );
        },
      });
      const tools = yield* ProfileTools.toolkit.pipe(
        Effect.provide(
          Access.HandlersLayer.layer(ProfileTools.handlers).pipe(Layer.provide(forwarding)),
        ),
      );
      const service = yield* SidebarProfiles.SidebarProfiles;
      const readOnly = { ...scope, client: { ...scope.client!, access: "read-only" as const } };
      const list = yield* tools
        .handle("t3_profiles_list", {})
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(Invocation.McpInvocationContext, readOnly),
        );
      assert.deepEqual(list.at(-1)?.result, { environmentId, sequence: 0, profiles: [] });
      const input = { id: "work", name: "Work" };
      const denied = yield* tools
        .handle("t3_profile_create", input)
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(Invocation.McpInvocationContext, readOnly),
        );
      assert.equal(denied.at(-1)?.isFailure, true);
      assert.equal((yield* service.snapshot).sequence, 0);
      const created = yield* tools
        .handle("t3_profile_create", input)
        .pipe(Stream.unwrap, Stream.runCollect);
      assert.equal(created.at(-1)?.isFailure, false);
      const personal = yield* Personal.PersonalWorkstreams;
      yield* personal.put(workstream("billing"));
      const mixed = {
        profileId: "work",
        expectedSequence: 1,
        threadIds: [threadId],
        workstreamIds: ["billing"],
      };
      const fenced = yield* tools.handle("t3_profile_members_set", mixed).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.provideService(Invocation.McpInvocationContext, {
          ...scope,
          client: { ...scope.client!, linked: true, access: "auto" },
        }),
      );
      assert.equal(fenced.at(-1)?.isFailure, true);
      assert.deepEqual((yield* service.snapshot).memberships, []);
      const assigned = yield* tools
        .handle("t3_profile_members_set", mixed)
        .pipe(Stream.unwrap, Stream.runCollect);
      assert.equal(assigned.at(-1)?.isFailure, false);
      assert.equal((yield* service.snapshot).memberships.length, 2);
      yield* personal.assign({ threadId, workstream: workstream("billing"), expectedRevision: 0 });
      const grouped = yield* tools
        .handle("t3_profile_members_set", { ...mixed, expectedSequence: 2, profileId: null })
        .pipe(Stream.unwrap, Stream.runCollect);
      assert.equal(grouped.at(-1)?.isFailure, true);
      assert.include(JSON.stringify(grouped.at(-1)?.encodedResult), "Workstream's profile decides");
      const update = {
        id: "work",
        environmentId: EnvironmentId.make("missing-peer"),
        expectedSequence: 2,
        delete: true,
      };
      const remote = yield* tools
        .handle("t3_profile_update", update)
        .pipe(Stream.unwrap, Stream.runCollect);
      assert.equal(remote.at(-1)?.isFailure, true);
      assert.deepEqual(forwarded, [["t3_profile_update", update.environmentId, update]]);
      assert.equal((yield* service.list).profiles[0]?.id, "work");
    }).pipe(
      Effect.provideService(Invocation.McpInvocationContext, scope),
      Effect.provide(Layer.merge(threads, profilesFixture)),
    ),
);
