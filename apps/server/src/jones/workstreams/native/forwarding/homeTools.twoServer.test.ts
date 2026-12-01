import { dispatchWorkstreamCli, WorkstreamCliError } from "../../operations/cli.ts";
import * as SourceTools from "./sourceTools.ts";
import * as Attempts from "../../nativeProvider/attemptRepository.ts";
import { request as settlementRequest } from "../../nativeProvider/testFixtures.ts";
import attemptsMigration from "../../../persistence/Migrations/005_JonesWorkstreamsNativeAttempts.ts";
import proofMigration from "../../../persistence/Migrations/107_JonesWorkstreamsSettlementProofs.ts";
import * as Local from "../registry/localTransport.ts";
import * as Runner from "../registry/effectRunner.ts";
import * as Appearance from "../registry/appearance.ts";
import * as Counts from "../registry/counts.ts";
import * as Placements from "../registry/placements.ts";
import * as Resolver from "../providers/referenceResolver.ts";
import * as Settlement from "../providers/localSettlement.ts";
import * as GitHub from "../providers/githubPrObserver.ts";
import * as Member from "./memberTransport.ts";
import * as Gateway from "../../../../workstreams/WorkstreamGateway.ts";
// @effect-diagnostics nodeBuiltinImport:off -- Retained synthetic SQLite files under the task-owned evidence root.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import * as Wire from "@t3tools/contracts";
import * as Native from "@t3tools/contracts/jones/workstreamsNative";
import type { WorkstreamOperationRequest } from "@t3tools/contracts/jones/workstreamOperations";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { toolkitRegistration } from "../../../../mcp/McpHttpServer.ts";
import * as Threads from "../../../../orchestration-v2/ThreadManagementService.ts";
import type * as Scope from "effect/Scope";
import {
  descriptorOf,
  servePeer,
  layerLinkingEnvironment,
  linkTo,
} from "../../../../peer/PeerLinks.testkit.ts";
import * as Links from "../../../../peer/PeerLinks.ts";
import * as Mcp from "../../../../mcp/McpInvocationContext.ts";
import * as Tools from "../../../mcp/workstreams/tools.ts";
import * as Handlers from "../../../mcp/workstreams/handlers.ts";
import { NativeHome } from "../mode/authorityMode.ts";
import * as Session from "../registry/session.ts";
import * as Registry from "../registry/service.ts";
import * as RegistryStore from "../store/registryStore.ts";
import * as Bindings from "../store/bindingStore.ts";
import * as Operations from "../store/operationStore.ts";
import * as Fixture from "../store/sql.testkit.ts";
import migration from "../../../persistence/Migrations/125_JonesWorkstreamsNative.ts";
import * as Source from "../providers/localAttestation.ts";
import * as Provider from "../../nativeProvider/service.ts";
import { binding as enrollment, makeProviderFixture } from "../../nativeProvider/testFixtures.ts";
import * as Recorded from "../runtime/recordedCaller.ts";
import * as Boundary from "../runtime/admission.ts";
import * as Guard from "./guard.ts";
import * as Home from "./homeTools.ts";
import * as Client from "./homeClient.ts";
import * as Relay from "./relay.ts";
import * as Forwarder from "./forwarder.ts";
import { canonicalJson } from "../../operations/encoding.ts";
const A = "home:test",
  B = enrollment.source_instance_id;
const home = {
  ...Fixture.scope,
  owner_id: enrollment.owner_id,
  canonical_origin: "https://native.workstreams.invalid",
  home_environment_id: A,
  served_by_environment_id: A,
  server_generation: 1,
};
const target = Guard.targetOf(home);
const app = { kind: "app" as const };
const limits = { runtimeMode: "auto" as const, interactionMode: "default" as const };
const homeCaller = {
  principal_id: "principal:home",
  source_environment_id: A,
  binding_version: 1,
  origin: app,
};
// Deliberately retained through delivery, including failures; the task/CI evidence owner owns this unique root.
const roots =
  process.env.NW_J3_FORWARDING_FIXTURE_ROOT ??
  NodePath.join(NodeOS.tmpdir(), "jones-native-forwarding-evidence");
const directory = () => {
  NodeFS.mkdirSync(roots, { recursive: true });
  return NodeFS.mkdtempSync(NodePath.join(roots, "two-server-"));
};
const seed = (member = false) =>
  Effect.gen(function* () {
    yield* migration;
    const sql = yield* SqlClient.SqlClient,
      store = yield* RegistryStore.RegistryStore,
      bindings = yield* Bindings.BindingStore;
    yield* sql`INSERT INTO jones_workstreams_keys(key_id,registry_instance_id,scope,state,created_at) VALUES ('test-home',${home.registry_instance_id},'home','active',${Fixture.now}),('test-local',${home.registry_instance_id},'local','active',${Fixture.now})`;
    if (!member) {
      const { served_by_environment_id: _served, ...registryHome } = home;
      yield* store.initialize({
        ...registryHome,
        registry_version: 0,
        lineage: "native",
        active_key_id: "test-home",
        state: "active",
      });
      for (const [environment_id, principal_id] of [
        [A, homeCaller.principal_id],
        [B, enrollment.principal_id],
      ] as const) {
        yield* store.appendPlain(
          { registry_instance_id: home.registry_instance_id, owner_id: home.owner_id },
          "principals",
          { environment_id, principal_id, kind: "environment", provenance: '{"kind":"synthetic"}' },
        );
        yield* store.appendPlain(
          { registry_instance_id: home.registry_instance_id, owner_id: home.owner_id },
          "grants",
          {
            principal_id,
            grant_version: 1,
            grant_id: "grant:" + principal_id,
            permissions: '["workstreams:read","workstreams:write"]',
            state: "active",
          },
        );
      }
      yield* store.appendPlain(
        { registry_instance_id: home.registry_instance_id, owner_id: home.owner_id },
        "source_bindings",
        {
          provider: "t3",
          source_instance_id: B,
          authority_namespace: enrollment.authority_namespace,
          store_generation: enrollment.store_generation,
          binding_version: 1,
          state: "active",
        },
      );
    }
    yield* bindings.bind(
      {
        ...Fixture.scope,
        owner_id: home.owner_id,
        home_environment_id: A,
        home_generation: 1,
        principal_id: member ? enrollment.principal_id : homeCaller.principal_id,
        binding_version: 1,
        state: "active",
      },
      null,
    );
  });
const homeLayer = (filename: string) => {
  const persistence = Fixture.testLayer({ filename }).pipe(
    Layer.provideMerge(Layer.succeed(NativeHome, home)),
  );
  const guard = Guard.layer.pipe(Layer.provideMerge(persistence));
  const session = Guard.sessionLayer.pipe(
    Layer.provideMerge(Session.layer),
    Layer.provideMerge(guard),
  );
  const registry = Registry.layer.pipe(Layer.provideMerge(session));
  const deniedCallers = Recorded.layer.pipe(
    Layer.provide(
      Layer.succeed(Recorded.CallerAuthority, {
        capture: () => Effect.fail(new Recorded.RecordedCallerFence({ code: "unavailable" })),
        refresh: () => Effect.fail(new Recorded.RecordedCallerFence({ code: "unavailable" })),
        checkTarget: () => Effect.fail(new Recorded.RecordedCallerFence({ code: "unavailable" })),
      }),
    ),
  );
  const runner = Runner.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Resolver.unconfiguredLayer,
        Settlement.unconfiguredLayer,
        GitHub.unconfiguredLayer,
        deniedCallers,
      ),
    ),
  );
  const readers = Layer.mergeAll(Appearance.layer, Counts.layer, Placements.layer, runner).pipe(
    Layer.provideMerge(registry),
    Layer.provideMerge(
      Layer.succeed(Placements.PlacementTrust, {
        readTrustSnapshot: () => ({
          trustedEnvironments: [
            {
              environmentId: B,
              authorityNamespace: enrollment.authority_namespace,
              storeGeneration: enrollment.store_generation,
            },
          ],
          readiness: "ready",
        }),
      }),
    ),
  );
  return Home.layer.pipe(Layer.provideMerge(Local.layer.pipe(Layer.provideMerge(readers))));
};
const callerRecord = (at: number): Recorded.RecordedCallerV1 => ({
  version: 1,
  captured_at: at,
  origin: app,
  auth: {
    kind: "bearer",
    session_id: "synthetic-app-session",
    subject: "synthetic-app",
    method: "bearer-access-token",
  },
  source_environment_id: B,
  registry_principal_id: enrollment.principal_id,
  singleton_binding_version: 1,
  grant_version: 1,
  source: {
    environment_id: B,
    authority_namespace: enrollment.authority_namespace,
    store_generation: enrollment.store_generation,
    binding_version: 1,
    enrollment_id: enrollment.enrollment_id,
    enrollment_session_id: enrollment.session_id,
  },
  destination: {
    registry_instance_id: home.registry_instance_id,
    owner_id: home.owner_id,
    home_environment_id: A,
    home_generation: 1,
    principal_id: enrollment.principal_id,
    binding_version: 1,
  },
  ceiling: {
    permissions: ["workstreams:read", "workstreams:write"],
    scopes: [Wire.AuthOrchestrationReadScope, Wire.AuthOrchestrationOperateScope],
    capabilities: [],
    limits: null,
  },
});
const sourceFixture = () => {
  const fixture = makeProviderFixture();
  return Source.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(
          Source.NativeProvider,
          Provider.makeWorkstreamsNativeProvider(fixture.ports, "v2"),
        ),
        Layer.effect(
          Source.SourceAdmission,
          Effect.map(Bindings.BindingStore, (bindings) => ({
            authorize: (input) =>
              Effect.gen(function* () {
                const bound = yield* bindings
                  .read()
                  .pipe(
                    Effect.mapError(
                      () => new Source.ProviderError({ code: "provider_unavailable" }),
                    ),
                  );
                if (
                  !bound ||
                  bound.home_generation !== input.expected_home.server_generation ||
                  bound.home_environment_id !== input.expected_home.home_environment_id
                )
                  return yield* new Source.ProviderError({ code: "generation_mismatch" });
                return enrollment;
              }),
          })),
        ),
      ),
    ),
  );
};
const memberLayer = (
  filename: string,
  client: Client.WorkstreamsHomeClient["Service"],
  active: { value: boolean },
  origin: Native.WorkstreamsNativeRelay["origin"] = app,
) => {
  const persistence = Fixture.testLayer({ filename }).pipe(
    Layer.provideMerge(Layer.succeed(NativeHome, { ...home, served_by_environment_id: B })),
  );
  const recorded = Recorded.layer.pipe(
    Layer.provide(
      Layer.succeed(Recorded.CallerAuthority, {
        capture: () =>
          Effect.map(Clock.currentTimeMillis, (at) => ({ ...callerRecord(at), origin })),
        refresh: (record) =>
          Effect.succeed({
            admission: record,
            registry_active: active.value,
            singleton_active: active.value,
            source_binding_active: active.value,
            grant: { active: active.value, version: 1, permissions: record.ceiling.permissions },
            enrollment: {
              enrollment_id: enrollment.enrollment_id,
              session_id: enrollment.session_id,
              active: true,
              issued_at: 0,
              expires_at: 9e12,
            },
            session: {
              session_id: "synthetic-app-session",
              subject: "synthetic-app",
              method: "bearer-access-token",
              scopes: record.ceiling.scopes,
              issued_at: 0,
              expires_at: 9e12,
              revoked: !active.value,
            },
            credential: null,
            run: null,
            trusted_cli_authority_id: null,
          }),
        checkTarget: () =>
          active.value
            ? Effect.void
            : Effect.fail(new Recorded.RecordedCallerFence({ code: "not_granted" })),
      }),
    ),
  );
  const relay = Relay.layer.pipe(
    Layer.provideMerge(recorded),
    Layer.provideMerge(sourceFixture()),
    Layer.provideMerge(
      Layer.succeed(Boundary.CallerBoundary, {
        current: () =>
          Effect.succeed({
            origin,
            check: () =>
              active.value
                ? Effect.void
                : Effect.fail(new Source.ProviderError({ code: "not_granted" })),
          }),
      }),
    ),
    Layer.provideMerge(persistence),
  );
  return Forwarder.layer.pipe(
    Layer.provideMerge(relay),
    Layer.provideMerge(Layer.succeed(Client.WorkstreamsHomeClient, client)),
  );
};
const harness = Effect.gen(function* () {
  const root = yield* Effect.sync(directory);
  const homeContext = yield* homeLayer(NodePath.join(root, "A.sqlite")).pipe(Layer.build);
  yield* seed().pipe(Effect.provideContext(homeContext));
  const actual = Context.get(homeContext, Home.HomeTools);
  const approved = new Map<string, Guard.PeerLinkAuthContext["Service"]>();
  const failures = { loseReply: false, unavailable: false, operationCalls: 0 };
  const bindAuth = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const scope = yield* Effect.serviceOption(Mcp.McpInvocationContext);
      const client = Option.isSome(scope) ? scope.value.client : undefined;
      const auth = client ? approved.get(client.sessionId) : undefined;
      return yield* auth
        ? effect.pipe(Effect.provideService(Guard.PeerLinkAuthContext, auth))
        : effect;
    });
  const service: Home.HomeTools["Service"] = {
    context: () => bindAuth(actual.context()),
    bind: (i) => bindAuth(actual.bind(i)),
    command: (i) => bindAuth(actual.command(i)),
    operation: (i) => bindAuth(actual.operation(i)),
    receipts: (i) => bindAuth(actual.receipts(i)),
    read: (i) => bindAuth(actual.read(i)),
  };
  const tools = toolkitRegistration(Tools.NativeHomeToolkit, Handlers.nativeHomeHandlers).pipe(
    Layer.provide(Layer.succeed(Home.HomeTools, service)),
    Layer.provide(Layer.succeed(NativeHome, home)),
    Layer.provide(Layer.mock(Threads.ThreadManagementService)({})),
  );
  const peer = yield* servePeer(descriptorOf(A, "A"), tools);
  const linking = yield* layerLinkingEnvironment(descriptorOf(B, "B")).pipe(Layer.build);
  const links = Context.get(linking, Links.PeerLinks);
  yield* linkTo(links, peer);
  const sessions = yield* peer.linkedSessions;
  expect(sessions).toHaveLength(1);
  const sessionId = sessions[0]!.sessionId;
  approved.set(sessionId, { session_id: sessionId, environment_id: B, expected_home: target });
  const clientContext = yield* Client.layer.pipe(
    Layer.provide(Layer.succeedContext(linking)),
    Layer.build,
  );
  const realClient = Context.get(clientContext, Client.WorkstreamsHomeClient);
  // Fault injection happens outside the real transport and after the home commits.
  const client: Client.WorkstreamsHomeClient["Service"] = {
    ...realClient,
    context: (...args) =>
      failures.unavailable
        ? Effect.fail(new Client.HomeClientError({ code: "home_unreachable", dispatched: false }))
        : realClient.context(...args),
    operation: (...args) =>
      Effect.sync(() => {
        failures.operationCalls += 1;
      }).pipe(
        Effect.andThen(realClient.operation(...args)),
        Effect.flatMap((result) =>
          failures.loseReply
            ? Effect.fail(
                new Client.HomeClientError({ code: "home_unreachable", dispatched: true }),
              )
            : Effect.succeed(result),
        ),
      ),
  };
  const active = { value: true };
  const memberFilename = NodePath.join(root, "B.sqlite");
  const memberContext = yield* memberLayer(memberFilename, client, active).pipe(Layer.build);
  yield* seed(true).pipe(Effect.provideContext(memberContext));
  const create = Effect.gen(function* () {
    const registry = Context.get(homeContext, Registry.Registry);
    const snapshot = yield* registry.snapshot(homeCaller);
    const result = yield* registry.submit(
      homeCaller,
      canonicalJson({
        command_id: "synthetic-create-command-0001",
        expected_server_generation: 1,
        expected_registry_version: snapshot.context.registry_version,
        action: {
          operation: "create_workstream",
          name: "Synthetic cross-environment Workstream",
          lifecycle: "active",
          progress: { state: "unknown" },
          sort_order: 0,
        },
      }),
    );
    expect(result.receipt.state).toBe("committed");
    if (result.receipt.state !== "committed") return yield* Effect.die("create failed");
    return result.receipt.effects.workstream_versions[0]!.workstream_id;
  }).pipe(Effect.provideContext(homeContext));
  const workstream = yield* create;
  const request = (id = "synthetic-placement-operation-0001"): WorkstreamOperationRequest => ({
    contract: "workstream-operations/1.0.0",
    operation_id: id,
    origin: app,
    kind: "set_primary",
    thread: { environment_id: B, thread_id: "thread-synthetic" },
    target: {
      kind: "workstream",
      registry_id: home.registry_instance_id,
      owner_id: home.owner_id,
      workstream_id: workstream,
    },
    expected: { kind: "unassigned" },
  });
  const forwarder = Context.get(memberContext, Forwarder.Forwarder);
  return {
    root,
    homeContext,
    memberContext,
    memberFilename,
    linking,
    client,
    realClient,
    forwarder,
    request,
    failures,
    active,
    approved,
    sessionId,
    peer,
    links,
  };
});
const test = <E>(
  name: string,
  body: (h: Effect.Success<typeof harness>) => Effect.Effect<void, E, Scope.Scope>,
) =>
  it.live(name, () =>
    Effect.gen(function* () {
      const h = yield* harness;
      yield* body(h);
    }).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeCrypto.layer))),
  );

test("B source-admitted app operation traverses actual PeerMcpClient into encrypted A; duplicate has one primary", (h) =>
  Effect.gen(function* () {
    const first = yield* h.forwarder.operation(h.request());
    expect(first.state).toBe("committed");
    const duplicate = yield* h.forwarder.operation(h.request());
    expect(duplicate).toEqual(first);
    const snapshot = yield* Context.get(h.homeContext, Registry.Registry).snapshot(homeCaller);
    expect(
      [...snapshot.state.memberships.values()].filter(
        (m) => m.kind === "primary" && m.closed === null,
      ),
    ).toHaveLength(1);
    const memberStore = Context.get(h.memberContext, RegistryStore.RegistryStore);
    expect(yield* memberStore.list(home, "memberships")).toHaveLength(0);
  }));
test("A unavailable before dispatch writes no B forward or A membership", (h) =>
  Effect.gen(function* () {
    h.failures.unavailable = true;
    expect((yield* h.forwarder.operation(h.request()).pipe(Effect.result))._tag).toBe("Failure");
    expect(yield* Context.get(h.memberContext, Operations.OperationStore).open()).toHaveLength(0);
    expect(
      (yield* Context.get(h.homeContext, Registry.Registry).snapshot(homeCaller)).state.memberships
        .size,
    ).toBe(0);
  }));
test("lost reply after commit remains pinned and reconciles after member restart", (h) =>
  Effect.gen(function* () {
    h.failures.loseReply = true;
    const lost = yield* h.forwarder.operation(h.request()).pipe(Effect.result);
    expect(lost._tag).toBe("Failure");
    const row = yield* Context.get(h.memberContext, Operations.OperationStore).read(
      h.request().operation_id,
    );
    expect(row?.state).toBe("reconciling");
    expect(row?.destination.home_environment_id).toBe(A);
    h.failures.loseReply = false;
    const restarted = yield* memberLayer(h.memberFilename, h.client, h.active).pipe(Layer.build);
    const value = yield* Context.get(restarted, Forwarder.Forwarder).reconcile(
      h.request().operation_id,
    );
    expect(value.state).toBe("committed");
    expect(
      (yield* Context.get(h.homeContext, Registry.Registry).snapshot(homeCaller)).state.memberships
        .size,
    ).toBe(1);
  }));
test("current caller revocation fences recovery without new effect", (h) =>
  Effect.gen(function* () {
    h.failures.loseReply = true;
    yield* h.forwarder.operation(h.request()).pipe(Effect.result);
    h.failures.loseReply = false;
    h.active.value = false;
    expect((yield* h.forwarder.reconcile(h.request().operation_id).pipe(Effect.result))._tag).toBe(
      "Failure",
    );
    expect(
      (yield* Context.get(h.homeContext, Registry.Registry).snapshot(homeCaller)).state.memberships
        .size,
    ).toBe(1);
  }));
test("actual home generation bump leaves the open record pinned without resubmission", (h) =>
  Effect.gen(function* () {
    h.failures.loseReply = true;
    yield* h.forwarder.operation(h.request()).pipe(Effect.result);
    h.failures.loseReply = false;
    const store = Context.get(h.homeContext, RegistryStore.RegistryStore);
    const previous = yield* store.context(home);
    if (!previous) return yield* Effect.die("Missing synthetic home.");
    const changed = yield* store.advance(home, previous, { generation: true });
    expect(changed.server_generation).toBe(2);
    expect(changed.registry_version).toBe(previous.registry_version);
    expect((yield* h.forwarder.reconcile(h.request().operation_id).pipe(Effect.result))._tag).toBe(
      "Failure",
    );
    const row = yield* Context.get(h.memberContext, Operations.OperationStore).read(
      h.request().operation_id,
    );
    expect(row?.state).toBe("reconciling");
    expect(row?.destination.home_generation).toBe(1);
    expect(h.failures.operationCalls).toBe(1);
  }));
test("unbound link cannot claim an environment by an MCP argument", (h) =>
  Effect.gen(function* () {
    h.approved.clear();
    expect((yield* h.realClient.context(target, limits).pipe(Effect.result))._tag).toBe("Failure");
  }));
test("third-source claim and linked metadata are refused without domain writes", (h) =>
  Effect.gen(function* () {
    const base = h.request();
    const foreign = {
      ...base,
      thread: { environment_id: "third:source", thread_id: "thread-synthetic" },
    };
    expect((yield* h.forwarder.operation(foreign).pipe(Effect.result))._tag).toBe("Failure");
    const request = {
      contract: "workstream-operations/1.0.0" as const,
      kind: "create_workstream" as const,
      operation_id: "linked-metadata-operation-0001",
      origin: { kind: "agent" as const },
      registry: { registry_id: home.registry_instance_id, owner_id: home.owner_id },
      workstream: {
        name: "forbidden",
        lifecycle: "active" as const,
        progress: { state: "unknown" as const },
        sort_order: 0,
      },
    };
    const value = yield* h.realClient
      .operation(
        {
          expected_home: target,
          relay: {
            source_environment_id: B,
            origin: request.origin,
            linked_origin_environment_id: A,
            hop: 1,
          },
          request,
          request_sha256: Home.digest(canonicalJson(request)),
        },
        limits,
      )
      .pipe(Effect.result);
    expect(value._tag).toBe("Failure");
  }));
test("forward plaintext sentinels are absent from encrypted B SQLite and WAL", (h) =>
  Effect.gen(function* () {
    yield* h.forwarder.operation(h.request());
    for (const filename of [h.memberFilename, h.memberFilename + "-wal"])
      if (NodeFS.existsSync(filename)) {
        const bytes = NodeFS.readFileSync(filename);
        expect(bytes.includes(Buffer.from("thread-synthetic"))).toBe(true); // routing ID is allowed plaintext
        expect(bytes.includes(Buffer.from("synthetic-app-session"))).toBe(false);
        expect(bytes.includes(Buffer.from('"expected_home"'))).toBe(false);
      }
  }));

test("member lists retain memory cache while detail becomes unavailable; native placement provenance does not leak into v1", (h) =>
  Effect.gen(function* () {
    yield* h.forwarder.operation(h.request());
    const memberContext = yield* Member.layer.pipe(
      Layer.provide(Layer.succeedContext(h.memberContext)),
      Layer.build,
    );
    const member = Context.get(memberContext, Member.MemberTransport);
    const gateway = yield* Gateway.make(member.transport, {
      binding: {
        registryId: home.canonical_origin,
        ownerId: home.owner_id,
        principalId: enrollment.principal_id,
        authorizationRevision: 1,
      },
    });
    const live = yield* member.readMetadata();
    expect(live.source).toBe("live");
    expect(live.stale).toBe(false);
    const native = yield* member.nativePlacements({
      identities: [{ source_instance_id: B, native_thread_id: "thread-synthetic" }],
      limit: 100,
    });
    expect(native.provenance.home_environment_id).toBe(A);
    expect(native.provenance.home_generation).toBe(1);
    expect(native.items[0]?.attestation_source).toBe("native");
    const v1 = yield* member.transport.listThreadPlacements!({
      identities: [{ source_instance_id: B, native_thread_id: "thread-synthetic" }],
      limit: 100,
    });
    expect("provenance" in v1).toBe(false);
    expect("attestation_source" in v1.items[0]!).toBe(false);
    h.failures.unavailable = true;
    const cached = yield* member.readMetadata();
    expect(cached.source).toBe("cache");
    expect(cached.stale).toBe(true);
    const request = h.request();
    const workstreamId =
      request.kind === "set_primary" && request.target.kind === "workstream"
        ? request.target.workstream_id
        : "missing";
    expect((yield* gateway.readDetail(workstreamId).pipe(Effect.result))._tag).toBe("Failure");
  }));

test("expired outgoing link is unavailable before acceptance and reports its actual status", (h) =>
  Effect.gen(function* () {
    const sql = Context.get(h.linking, SqlClient.SqlClient);
    yield* sql`UPDATE jones_peer_environment_links SET expires_at = '2020-01-01T00:00:00.000Z' WHERE environment_id = ${A}`;
    expect(yield* h.realClient.linkStatus(target)).toBe("expired");
    const value = yield* h.forwarder.operation(h.request()).pipe(Effect.result);
    expect(value._tag).toBe("Failure");
    expect(yield* Context.get(h.memberContext, Operations.OperationStore).open()).toHaveLength(0);
  }));
test("closed relay contract rejects a second hop and revoked grants cannot reuse home tools", (h) =>
  Effect.gen(function* () {
    expect(
      Option.isNone(
        decodeOptionWorkstreamsNativeRelay({
          source_environment_id: B,
          origin: app,
          linked_origin_environment_id: null,
          hop: 2,
        }),
      ),
    ).toBe(true);
    const store = Context.get(h.homeContext, RegistryStore.RegistryStore);
    yield* store.appendPlain(
      { registry_instance_id: home.registry_instance_id, owner_id: home.owner_id },
      "grants",
      {
        principal_id: enrollment.principal_id,
        grant_version: 2,
        grant_id: "grant-revoked",
        permissions: "[]",
        state: "revoked",
      },
    );
    const result = yield* h.realClient.context(target, limits).pipe(Effect.result);
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") expect(result.failure.code).toBe("not_granted");
  }));

// Reverse-direction calls use the same encrypted B store and the released attempt repository.
// Provider engine/evidence and current source admission are explicit synthetic ports.
const sourcePeer = (h: Effect.Success<typeof harness>) =>
  Effect.gen(function* () {
    const fixture = makeProviderFixture(),
      active = { value: true },
      calls: string[] = [];
    const sql = Context.get(h.memberContext, SqlClient.SqlClient);
    yield* Effect.gen(function* () {
      yield* attemptsMigration;
      yield* proofMigration;
    }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
    const attemptsLayer = Attempts.NativeProviderAttemptsLive.pipe(
      Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
    );
    const attemptsContext = yield* attemptsLayer.pipe(Layer.build);
    const attempts = Context.get(attemptsContext, Attempts.NativeProviderAttempts);
    const ports: Provider.NativeProviderPorts = {
      ...fixture.ports,
      attempts,
      engine: {
        dispatch: (command) =>
          Effect.gen(function* () {
            const attempt = yield* attempts.get(settlementRequest).pipe(Effect.orDie);
            if (Option.isNone(attempt) || attempt.value.dispatchStartedAt === null)
              return yield* Effect.die("Dispatch preceded durable start.");
            calls.push(command.commandId);
            fixture.commit(
              command.commandId,
              command.type === "thread.settle" ? "settle" : "unsettle",
            );
            return { sequence: 1, storedEvents: [] };
          }),
      },
    };
    const admission = Layer.succeed(Source.SourceAdmission, {
      authorize: (input) =>
        Effect.gen(function* () {
          yield* Guard.assertTarget(input.expected_home, target).pipe(
            Effect.mapError(() => new Source.ProviderError({ code: "generation_mismatch" })),
          );
          if (!active.value) return yield* new Source.ProviderError({ code: "not_granted" });
          return enrollment;
        }),
    });
    const provider = Layer.succeed(
      Source.NativeProvider,
      Provider.makeWorkstreamsNativeProvider(ports, "v2"),
    );
    const services = Layer.mergeAll(Source.layer, Settlement.layer).pipe(
      Layer.provideMerge(
        Layer.mergeAll(admission, provider, Layer.succeedContext(attemptsContext)),
      ),
    );
    const make = SourceTools.layer.pipe(
      Layer.provide(services),
      Layer.provide(Layer.succeedContext(h.memberContext)),
    );
    let context = yield* make.pipe(Layer.build);
    const approved = new Map<string, Guard.PeerLinkAuthContext["Service"]>();
    const lost = { value: false };
    const call = <A, E, R>(
      f: (service: SourceTools.SourceTools["Service"]) => Effect.Effect<A, E, R>,
    ) =>
      Effect.gen(function* () {
        const scope = yield* Effect.serviceOption(Mcp.McpInvocationContext);
        const client = Option.isSome(scope) ? scope.value.client : undefined;
        const auth = client ? approved.get(client.sessionId) : undefined;
        const effect = f(Context.get(context, SourceTools.SourceTools));
        return yield* auth
          ? effect.pipe(Effect.provideService(Guard.PeerLinkAuthContext, auth))
          : effect;
      });
    const source: SourceTools.SourceTools["Service"] = {
      context: () => call((s) => s.context()),
      attest: (r) => call((s) => s.attest(r)),
      lookup: (r) => call((s) => s.lookup(r)),
      settle: (r) =>
        call((s) => s.settle(r)).pipe(
          Effect.flatMap((result) =>
            lost.value
              ? Effect.fail(new Source.ProviderError({ code: "provider_unavailable" }))
              : Effect.succeed(result),
          ),
        ),
    };
    const toolkit = toolkitRegistration(
      Tools.NativeSourceToolkit,
      Handlers.nativeSourceHandlers,
    ).pipe(
      Layer.provide(Layer.succeed(SourceTools.SourceTools, source)),
      Layer.provide(Layer.mock(Threads.ThreadManagementService)({})),
    );
    const peer = yield* servePeer(descriptorOf(B, "B source"), toolkit);
    const linking = yield* layerLinkingEnvironment(descriptorOf(A, "A home")).pipe(Layer.build);
    yield* linkTo(Context.get(linking, Links.PeerLinks), peer);
    const session = (yield* peer.linkedSessions)[0]!;
    approved.set(session.sessionId, {
      session_id: session.sessionId,
      environment_id: A,
      expected_home: target,
    });
    const clientContext = yield* SourceTools.peerClientLayer.pipe(
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(Layer.succeed(NativeHome, home)),
      Layer.build,
    );
    return {
      client: Context.get(clientContext, SourceTools.SourcePeerClient),
      active,
      calls,
      attempts,
      lost,
      approved,
      session,
      fixture,
      restart: () =>
        Effect.gen(function* () {
          context = yield* make.pipe(Layer.build);
        }),
    };
  });
test("home to source settlement loses its reply; service rebuild lookup retains original request and dispatches once", (h) =>
  Effect.gen(function* () {
    const s = yield* Effect.gen(function* () {
        const server = yield* Layer.mergeAll(
          NodeHttpServer.layerTest.pipe(Layer.fresh),
          NodeCrypto.layer,
        ).pipe(Layer.build);
        return yield* sourcePeer(h).pipe(Effect.provideContext(server));
      }),
      input = { expected_home: target, request: settlementRequest };
    const sourceContext = yield* s.client.attestation(B).context({ expected_home: target });
    expect(sourceContext.state).toBe("ready");
    s.lost.value = true;
    expect((yield* s.client.settlement.settle(input).pipe(Effect.result))._tag).toBe("Failure");
    expect(s.calls).toHaveLength(1);
    const before = yield* s.attempts.get(settlementRequest);
    expect(Option.isSome(before)).toBe(true);
    s.lost.value = false;
    yield* s.restart();
    const result = yield* s.client.settlement.lookup(input);
    expect(result.state).toBe("terminal");
    if (result.state === "terminal") expect(result.result.native_outcome).toBe("committed");
    expect(yield* s.attempts.get(settlementRequest)).toEqual(before);
    expect((yield* s.client.settlement.settle(input)).state).toBe("terminal");
    expect(s.calls).toHaveLength(1);
    s.active.value = false;
    expect((yield* s.client.settlement.lookup(input).pipe(Effect.result))._tag).toBe("Failure");
  }));
test("source tools refuse unbound home, generation change, third source and changed settlement association", (h) =>
  Effect.gen(function* () {
    const s = yield* Effect.gen(function* () {
        const server = yield* Layer.mergeAll(
          NodeHttpServer.layerTest.pipe(Layer.fresh),
          NodeCrypto.layer,
        ).pipe(Layer.build);
        return yield* sourcePeer(h).pipe(Effect.provideContext(server));
      }),
      input = { expected_home: target, request: settlementRequest };
    yield* s.client.settlement.settle(input);
    const changed = {
      ...input,
      request: {
        ...settlementRequest,
        native_action:
          settlementRequest.native_action === "settle"
            ? ("unsettle" as const)
            : ("settle" as const),
      },
    };
    const mismatch = yield* s.client.settlement.lookup(changed).pipe(Effect.result);
    expect(mismatch._tag).toBe("Success");
    if (mismatch._tag === "Success") {
      expect(mismatch.success.state).toBe("rejected");
      if (mismatch.success.state === "rejected")
        expect(mismatch.success.reason).toBe("idempotency_conflict");
    }
    expect(s.calls).toHaveLength(1);
    const foreign = {
      ...input,
      request: {
        ...settlementRequest,
        identity: { ...settlementRequest.identity, source_instance_id: "third:source" },
      },
    };
    expect((yield* s.client.settlement.settle(foreign).pipe(Effect.result))._tag).toBe("Failure");
    s.approved.set(s.session.sessionId, {
      session_id: s.session.sessionId,
      environment_id: A,
      expected_home: { ...target, server_generation: 2 },
    });
    expect((yield* s.client.settlement.lookup(input).pipe(Effect.result))._tag).toBe("Failure");
    s.approved.clear();
    expect(
      (yield* s.client.attestation(B).context({ expected_home: target }).pipe(Effect.result))._tag,
    ).toBe("Failure");
  }));

test("CLI dispatcher on B reaches the durable forwarder and retains CLI origin", (h) =>
  Effect.gen(function* () {
    const origin = { kind: "cli" as const };
    const cliContext = yield* memberLayer(h.memberFilename, h.client, h.active, origin).pipe(
      Layer.build,
    );
    const forwarder = Context.get(cliContext, Forwarder.Forwarder);
    const request = { ...h.request(), origin };
    const result = yield* dispatchWorkstreamCli(
      {
        submit: (input) =>
          forwarder
            .operation(input.request)
            .pipe(
              Effect.mapError((cause) => new WorkstreamCliError({ code: "request_failed", cause })),
            ),
        list: () => Effect.die("unexpected list"),
        read: () => Effect.die("unexpected read"),
        setupStatus: () => Effect.die("unexpected setup"),
      },
      { command: "assign", request, wait_ms: 0 },
    );
    expect("state" in result && result.state).toBe("committed");
    expect(
      (yield* Context.get(cliContext, Operations.OperationStore).read(request.operation_id))
        ?.origin,
    ).toEqual(origin);
  }));
test("raw metadata retains exact bytes and refuses a changed body with the same ID", (h) =>
  Effect.gen(function* () {
    const registry = Context.get(h.homeContext, Registry.Registry);
    const snapshot = yield* registry.snapshot(homeCaller);
    const command = {
      command_id: "synthetic-raw-create-0001",
      expected_server_generation: 1,
      expected_registry_version: snapshot.context.registry_version,
      action: {
        operation: "create_workstream",
        name: "Raw synthetic metadata",
        lifecycle: "active",
        progress: { state: "unknown" },
        sort_order: 0,
      },
    };
    const body = JSON.stringify(command, null, 2);
    const receipt = yield* h.forwarder.command({ body, origin: app });
    expect(receipt.state).toBe("committed");
    expect(yield* h.forwarder.command({ body, origin: app })).toEqual(receipt);
    const row = yield* Context.get(h.memberContext, Operations.OperationStore).read(
      command.command_id,
    );
    expect(row?.request_body.includes(JSON.stringify(body))).toBe(true);
    expect(
      (yield* h.forwarder
        .command({
          body: canonicalJson({ ...command, action: { ...command.action, name: "changed" } }),
          origin: app,
        })
        .pipe(Effect.result))._tag,
    ).toBe("Failure");
    expect((yield* registry.snapshot(homeCaller)).state.workstreams.size).toBe(2);
  }));

test("ambiguous source dispatch is lookup-only after rebuild when orchestration evidence is missing", (h) =>
  Effect.gen(function* () {
    const server = yield* Layer.mergeAll(
      NodeHttpServer.layerTest.pipe(Layer.fresh),
      NodeCrypto.layer,
    ).pipe(Layer.build);
    const s = yield* sourcePeer(h).pipe(Effect.provideContext(server));
    const input = { expected_home: target, request: settlementRequest };
    yield* s.client.settlement.settle(input);
    expect(s.calls).toHaveLength(1);
    s.fixture.receipts.clear();
    s.fixture.events.clear();
    yield* s.restart();
    expect((yield* s.client.settlement.lookup(input)).state).toBe("unknown");
    expect((yield* s.client.settlement.settle(input)).state).toBe("unknown");
    expect(s.calls).toHaveLength(1);
  }));
test("concurrent duplicate relays and a local home metadata command retain one primary", (h) =>
  Effect.gen(function* () {
    const registry = Context.get(h.homeContext, Registry.Registry);
    const snapshot = yield* registry.snapshot(homeCaller);
    const local = registry.submit(
      homeCaller,
      canonicalJson({
        command_id: "synthetic-concurrent-local-0001",
        expected_server_generation: 1,
        expected_registry_version: snapshot.context.registry_version,
        action: {
          operation: "create_workstream",
          name: "Concurrent home metadata",
          lifecycle: "active",
          progress: { state: "unknown" },
          sort_order: 0,
        },
      }),
    );
    yield* Effect.all(
      [
        h.forwarder.operation(h.request()).pipe(Effect.result),
        h.forwarder.operation(h.request()).pipe(Effect.result),
        local.pipe(Effect.result),
      ],
      { concurrency: 3 },
    );
    const result = yield* h.forwarder.reconcile(h.request().operation_id);
    expect(result.state).toBe("committed");
    const state = (yield* registry.snapshot(homeCaller)).state;
    expect(
      [...state.memberships.values()].filter((m) => m.kind === "primary" && m.closed === null),
    ).toHaveLength(1);
  }));

const decodeOptionWorkstreamsNativeRelay = Schema.decodeUnknownOption(
  Native.WorkstreamsNativeRelay,
);
