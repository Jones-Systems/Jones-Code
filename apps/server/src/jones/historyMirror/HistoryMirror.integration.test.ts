/* oxlint-disable t3code/no-mock-soup-in-tests -- Jones cases written with service mocks before this rule;
   migrate them to Story or real in-memory layers before adding cases. */
/* oxlint-disable effecttsgo/node-builtin-import -- synthetic replica files are inspected byte for byte. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { AuthSessionId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  HISTORY_MIRROR_INVENTORY_ROUTE,
  HISTORY_MIRROR_SYNC_ROUTE,
  type HistoryMirrorInventoryEntry,
  type HistoryMirrorInventoryResponse,
  type HistoryMirrorSyncResponse,
  THREAD_HISTORY_MIRROR_VERSION,
} from "@t3tools/contracts/jones/historyMirror";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadListResult,
  type OrchestratorMcpThreadReadResult,
} from "@t3tools/contracts/orchestratorMcp";
import { PeerLinkError } from "@t3tools/contracts/peerLink";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { SqliteReaderAdmissionError } from "@t3tools/shared/jones/sqliteReaders/admissionFailure";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import { describe, expect } from "vite-plus/test";

import * as Auth from "../../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as Config from "../../config.ts";
import * as Environment from "../../environment/ServerEnvironment.ts";
import * as Links from "../../peer/PeerLinks.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { traceSqlRouting } from "../../persistence/testkit/SqliteRouting.ts";
import * as Settings from "../../serverSettings.ts";
import { peerTransportFailures } from "../peerTransport/PeerMcpTransport.ts";
import { runMigrations as runJonesMigrations } from "../persistence/JonesMigrations.ts";
import { makeMigrationTemplate } from "../persistence/migrationTemplate.ts";
import { makePeerLinkSourceReadGrants } from "../persistence/PeerLinkSourceReadGrants.ts";
import { readerPoolOptions } from "../serverParallelism/persistenceOptions.ts";
import { backgroundRead } from "../serverParallelism/readClassification.ts";
import { makeHistoryMirrorControl } from "./controlStore.ts";
import * as HistoryMirror from "./HistoryMirror.ts";
import { routeLayer } from "./http.ts";
import { isMirrorReadTool, routeRead } from "./mcp.ts";
import { postPeer } from "./peerHttp.ts";
import { Replica, ReplicaCorruptError, replicaPath } from "./replica.ts";
import * as Signals from "./signals.ts";
import { inventoryDigest } from "./sourceExport.ts";
import { mirrorKeyName, SOURCE_EPOCH_NAME } from "./tickets.ts";

const START = Date.parse("2026-03-01T00:00:00.000Z");
const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));
const DAY = 24 * 60 * 60 * 1000;
const P1 = ProjectId.make("project-alpha");
const P2 = ProjectId.make("project-private");
const WEBHOOK_SECRET = "SyntheticHookToken123";
const SIDECHAT_CANARY = "SIDECHAT_CANARY_TEXT";

// Migrate and verify an empty database once. Restore only its schema and migration
// seed rows into each node's private in-memory database before seeding the scenario.
const migrateDatabase = makeMigrationTemplate().wrap(
  Effect.andThen(runMigrations(), runJonesMigrations()),
);

interface Network {
  readonly handlers: Map<
    string,
    (request: Request, context: Context.Context<never>) => Promise<Response>
  >;
  readonly offline: Set<string>;
  readonly hits: Array<{ readonly origin: string; readonly path: string }>;
  /** Authentication failures a node answers with, by origin, instead of reading its sessions. */
  readonly authFailures: Map<string, Auth.ServerAuthInternalError>;
  /** How many of the next link lookups end with an interrupt inherited from shared work. */
  interruptedLookups: number;
  /** When every node answers that the link just used now ends, as a source that renews it does. */
  linkExpiresAt: DateTime.Utc | undefined;
  clock: Context.Context<never>;
}

const makeNetwork = (): Network => ({
  handlers: new Map(),
  offline: new Set(),
  hits: [],
  authFailures: new Map(),
  interruptedLookups: 0,
  linkExpiresAt: undefined,
  clock: Context.empty(),
});

type NodeServicesR =
  | SqlClient.SqlClient
  | ServerSecretStore.ServerSecretStore
  | Environment.ServerEnvironment
  | HistoryMirror.HistoryMirror
  | Signals.HistoryMirrorSignals
  | Config.ServerConfig;

interface Node {
  readonly id: EnvironmentId;
  readonly origin: string;
  readonly stateDir: string;
  /** Tokens other environments present here, by token. */
  readonly sessions: Map<string, AuthSessionId>;
  /** Links from this environment, by peer, with the token it presents there. */
  readonly links: Map<string, string>;
  /** When this environment believes each renewed link ends, by peer. */
  readonly linkEnds: Map<string, string>;
  readonly secrets: Map<string, Uint8Array>;
  readonly context: Context.Context<NodeServicesR>;
  readonly mirror: HistoryMirror.HistoryMirror["Service"];
  readonly run: <A, E>(effect: Effect.Effect<A, E, NodeServicesR>) => Effect.Effect<A, E>;
}

const memorySecrets = (store: Map<string, Uint8Array>) =>
  ServerSecretStore.ServerSecretStore.of({
    get: (name) => Effect.sync(() => Option.fromNullishOr(store.get(name))),
    set: (name, value) => Effect.sync(() => void store.set(name, new Uint8Array(value))),
    create: (name, value) => Effect.sync(() => void store.set(name, new Uint8Array(value))),
    getOrCreateRandom: (name, bytes) =>
      Effect.sync(() => {
        const existing = store.get(name);
        if (existing !== undefined) return existing;
        const created = crypto.getRandomValues(new Uint8Array(bytes));
        store.set(name, created);
        return created;
      }),
    remove: (name) => Effect.sync(() => void store.delete(name)),
  });

const makeNode = Effect.fn("test.makeNode")(function* (name: string, network: Network) {
  const id = EnvironmentId.make(`synthetic-${name}`);
  const origin = `https://${name}.invalid`;
  const sessions = new Map<string, AuthSessionId>();
  const links = new Map<string, string>();
  const linkEnds = new Map<string, string>();
  const secrets = new Map<string, Uint8Array>();
  const fetch: typeof globalThis.fetch = (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    network.hits.push({ origin: url.origin, path: url.pathname });
    const handler = network.handlers.get(url.origin);
    if (handler === undefined || network.offline.has(url.origin))
      return Promise.reject(new TypeError("fetch failed"));
    return handler(request, network.clock);
  };
  const services = Layer.mergeAll(
    Layer.succeed(ServerSecretStore.ServerSecretStore, memorySecrets(secrets)),
    Layer.mock(Environment.ServerEnvironment)({ getEnvironmentId: Effect.succeed(id) }),
    Layer.mock(Settings.ServerSettingsService)({
      getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
    }),
    Layer.mock(Auth.EnvironmentAuth)({
      authenticateMcpClient: (request) => {
        const failure = network.authFailures.get(origin);
        if (failure !== undefined) return Effect.fail(failure);
        const token = (request.headers.authorization ?? "").replace(/^Bearer /, "");
        const sessionId = sessions.get(token);
        return sessionId === undefined
          ? Effect.fail(new Auth.ServerAuthMissingCredentialError({}))
          : Effect.succeed({
              sessionId,
              label: "Synthetic",
              access: "read-only",
              peerLink: true,
              ...(network.linkExpiresAt === undefined
                ? {}
                : { linkExpiresAt: network.linkExpiresAt }),
            });
      },
    }),
    Layer.mock(Links.PeerLinks)({
      get: (peer) => Effect.succeed(links.has(peer) ? Option.some({} as never) : Option.none()),
      resolve: (peer) => {
        if (network.interruptedLookups > 0) {
          network.interruptedLookups--;
          return Effect.interrupt;
        }
        const token = links.get(peer);
        return token === undefined
          ? Effect.fail(new PeerLinkError({ reason: "unknown_link", message: "Not linked." }))
          : Effect.succeed({
              link: { environmentId: peer, expiresAt: DateTime.makeUnsafe(START + 30 * DAY) },
              url: `https://${peer.replace("synthetic-", "")}.invalid`,
              token,
              generation: "generation",
              capabilities: { threadHistoryMirrorVersion: THREAD_HISTORY_MIRROR_VERSION },
            } as unknown as Links.ResolvedPeerLink);
      },
      recordExpiry: (peer, generation, expiresAt) =>
        Effect.sync(() => {
          expect(generation).toBe("generation");
          linkEnds.set(peer, DateTime.formatIso(expiresAt));
        }),
    }),
    FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))),
    Signals.layer,
  );
  const base = Layer.mergeAll(
    Config.layerTest("/unused", { prefix: `jones-history-mirror-${name}-` }),
    NodeSqliteClient.layer({ filename: ":memory:" }),
  ).pipe(Layer.provideMerge(NodeServices.layer));
  const context = yield* Layer.build(
    HistoryMirror.layer.pipe(Layer.provideMerge(services), Layer.provideMerge(base)),
  );
  const run = <A, E>(effect: Effect.Effect<A, E, NodeServicesR>) =>
    Effect.provideContext(effect, context);
  yield* run(migrateDatabase);
  const web = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        routeLayer.pipe(
          Layer.provide(Layer.succeedContext(context)),
          Layer.provide(HttpServer.layerServices),
        ),
        { disableLogger: true },
      ),
    ),
    ({ dispose }) => Effect.promise(dispose),
  );
  network.handlers.set(origin, (request, clock) => web.handler(request, clock));
  const config = Context.get(context, Config.ServerConfig);
  return {
    id,
    origin,
    stateDir: config.stateDir,
    sessions,
    links,
    linkEnds,
    secrets,
    context,
    mirror: Context.get(context, HistoryMirror.HistoryMirror),
    run,
  } satisfies Node;
});

/** `from` links to `to`: `to` records a peer-link session `from` authenticates with. */
let linkCount = 0;
const link = Effect.fn("test.link")(function* (from: Node, to: Node) {
  linkCount++;
  const sessionId = AuthSessionId.make(`${from.id}-at-${to.id}-${linkCount}`);
  const token = `token-${from.id}-${to.id}-${linkCount}`;
  yield* to.run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO auth_sessions
        (session_id, subject, scopes, method, client_label, client_device_type, issued_at, expires_at)
        VALUES (${sessionId}, 'mcp-client', '[]', 'bearer-access-token', 'Synthetic', 'bot',
          ${iso(START - DAY)}, '2099-01-01T00:00:00.000Z')`;
      yield* makePeerLinkSourceReadGrants(sql).record(sessionId);
    }),
  );
  to.sessions.set(token, sessionId);
  from.links.set(to.id, token);
  return sessionId;
});

const setGrant = Effect.fn("test.setGrant")(function* (
  source: Node,
  sessionId: AuthSessionId,
  grant: {
    readonly allowMirrorSync?: boolean;
    readonly allowOfflineMirrorRead?: boolean;
    readonly excludedProjectIds?: ReadonlyArray<ProjectId>;
    readonly offlineRetentionDays?: number;
  },
) {
  return yield* source.run(
    Effect.gen(function* () {
      const control = makeHistoryMirrorControl(yield* SqlClient.SqlClient);
      const current = yield* control.activeGrant(sessionId);
      const result = yield* control.setGrant({
        sessionId,
        expectedRevision: current?.revision ?? 0,
        allowMirrorSync: grant.allowMirrorSync ?? false,
        allowOfflineMirrorRead: grant.allowOfflineMirrorRead ?? false,
        excludedProjectIds: [...(grant.excludedProjectIds ?? [])],
        offlineRetentionDays: grant.offlineRetentionDays ?? 7,
      });
      expect(result).not.toBe("conflict");
      return result;
    }),
  );
});

const revokeSession = Effect.fn("test.revoke")(function* (node: Node, sessionId: AuthSessionId) {
  for (const [token, session] of node.sessions)
    if (session === sessionId) node.sessions.delete(token);
  yield* node.run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE auth_sessions SET revoked_at = ${iso(START)} WHERE session_id = ${sessionId}`;
    }),
  );
});

const sourceSql = <A, E>(node: Node, use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
  node.run(Effect.flatMap(SqlClient.SqlClient, use));

const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const insertProject = (node: Node, projectId: ProjectId, title: string) =>
  sourceSql(
    node,
    (sql) => sql`INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${projectId}, ${title}, ${"/synthetic/" + projectId}, '[]', ${iso(START)}, ${iso(START)})`,
  );

const insertThread = (
  node: Node,
  input: {
    readonly id: string;
    readonly projectId: ProjectId;
    readonly title: string;
    readonly at: number;
    readonly payload?: Record<string, unknown>;
    readonly deletedAt?: string | null;
    readonly archivedAt?: string | null;
  },
) =>
  sourceSql(
    node,
    (sql) => sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
       created_at, updated_at, archived_at, deleted_at, payload_json)
      VALUES (${input.id}, ${input.projectId}, ${input.title}, 'codex', 'full-access', 'default',
        ${iso(START)}, ${iso(input.at)}, ${input.archivedAt ?? null}, ${input.deletedAt ?? null},
        ${json({ createdBy: "user", creationSource: "web", modelSelection: { model: "synthetic" }, ...input.payload })})`,
  );

const insertMessage = (
  node: Node,
  input: {
    readonly id: string;
    readonly threadId: string;
    readonly role: "user" | "assistant" | "system";
    readonly text: string;
    readonly at: number;
  },
) =>
  sourceSql(node, (sql) =>
    Effect.gen(function* () {
      yield* sql`INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
        VALUES (${input.id}, ${input.threadId}, 'run-1', ${input.role}, 0, ${iso(input.at)},
          ${iso(input.at)}, ${json({ text: input.text, attachments: [] })})`;
      yield* sql`UPDATE orchestration_v2_projection_threads SET updated_at = ${iso(input.at)}
        WHERE thread_id = ${input.threadId}`;
    }),
  );

const touchThread = (node: Node, threadId: string, at: number, set: "deleted" | "touch") =>
  sourceSql(node, (sql) =>
    set === "deleted"
      ? sql`UPDATE orchestration_v2_projection_threads
            SET deleted_at = ${iso(at)}, updated_at = ${iso(at)} WHERE thread_id = ${threadId}`
      : sql`UPDATE orchestration_v2_projection_threads SET updated_at = ${iso(at)}
            WHERE thread_id = ${threadId}`,
  );

const LONG_REPLY = Array.from({ length: 120 }, (_, index) => `line ${index} of a long reply.`).join(
  "\n",
);

/** Laptop's history: two projects, a side chat, an already-deleted thread. */
const seedLaptop = Effect.fn("test.seedLaptop")(function* (laptop: Node) {
  yield* insertProject(laptop, P1, "Alpha");
  yield* insertProject(laptop, P2, "Private");
  yield* insertThread(laptop, { id: "t-alpha", projectId: P1, title: "Needle plan", at: START });
  yield* insertMessage(laptop, {
    id: "m-alpha-1",
    threadId: "t-alpha",
    role: "user",
    text: "Plan the needle migration.",
    at: START + 1000,
  });
  yield* insertMessage(laptop, {
    id: "m-alpha-2",
    threadId: "t-alpha",
    role: "assistant",
    text: `Hook: https://example.invalid/api/hooks/task-1/${WEBHOOK_SECRET}\n${LONG_REPLY}`,
    at: START + 2000,
  });
  yield* insertMessage(laptop, {
    id: "m-alpha-3",
    threadId: "t-alpha",
    role: "system",
    text: "SYSTEM_ONLY_TEXT",
    at: START + 2500,
  });
  yield* insertThread(laptop, { id: "t-private", projectId: P2, title: "Private work", at: START });
  yield* insertMessage(laptop, {
    id: "m-private-1",
    threadId: "t-private",
    role: "user",
    text: "private needle",
    at: START + 3000,
  });
  yield* insertThread(laptop, { id: "t-beta", projectId: P1, title: "Beta notes", at: START });
  yield* insertMessage(laptop, {
    id: "m-beta-1",
    threadId: "t-beta",
    role: "user",
    text: "Beta question",
    at: START + 4000,
  });
  yield* insertThread(laptop, {
    id: "t-side",
    projectId: P1,
    title: "Side chat",
    at: START,
    payload: { lineage: { sideChat: true } },
  });
  yield* insertMessage(laptop, {
    id: "m-side-1",
    threadId: "t-side",
    role: "user",
    text: SIDECHAT_CANARY,
    at: START + 5000,
  });
  yield* insertThread(laptop, {
    id: "t-gone",
    projectId: P1,
    title: "Deleted earlier",
    at: START,
    deletedAt: iso(START),
  });
});

const world = Effect.fn("test.world")(function* () {
  yield* TestClock.setTime(START + 10_000);
  const network = makeNetwork();
  network.clock = Context.make(Clock.Clock, yield* Clock.Clock) as Context.Context<never>;
  const laptop = yield* makeNode("laptop", network);
  const mirror = yield* makeNode("mirror", network);
  const mini = yield* makeNode("mini", network);
  const peerD = yield* makeNode("peerd", network);
  const mirrorSession = yield* link(mirror, laptop);
  const miniSession = yield* link(mini, laptop);
  const peerDSession = yield* link(peerD, laptop);
  yield* link(mini, mirror);
  yield* link(peerD, mirror);
  yield* seedLaptop(laptop);
  const subscribe = (maxBytes?: number) =>
    mirror.mirror.setSubscription({
      sourceEnvironmentId: laptop.id,
      enabled: true,
      ...(maxBytes === undefined ? {} : { maxBytes }),
    });
  return {
    network,
    laptop,
    mirror,
    mini,
    peerD,
    mirrorSession,
    miniSession,
    peerDSession,
    subscribe,
  };
});

const subscription = (node: Node, source: Node) =>
  node.mirror.listSubscriptions.pipe(
    Effect.map((rows) => rows.find((row) => row.sourceEnvironmentId === source.id)),
  );

const listLocal = (node: Node, source: Node) =>
  node.mirror.mirrorRead(source.id, { type: "list", input: { limit: 50 } }) as Effect.Effect<
    OrchestratorMcpThreadListResult,
    OrchestratorMcpFailure
  >;

const readLocal = (
  node: Node,
  source: Node,
  input: Record<string, unknown> & { readonly threadId: string },
) =>
  node.mirror.mirrorRead(source.id, {
    type: "read",
    input: { ...input, threadId: ThreadId.make(input.threadId) },
  }) as Effect.Effect<OrchestratorMcpThreadReadResult, OrchestratorMcpFailure>;

const threadIds = (result: OrchestratorMcpThreadListResult) =>
  result.threads.map((thread) => thread.threadId as string).toSorted();

const replicaBytes = (node: Node, source: Node) => {
  const path = replicaPath(node.stateDir, source.id);
  return ["", "-wal"]
    .map((suffix) =>
      NodeFS.existsSync(path + suffix) ? NodeFS.readFileSync(path + suffix) : Buffer.alloc(0),
    )
    .reduce((all, part) => Buffer.concat([all, part]));
};

// oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- a zero-delay macrotask boundary that lets the in-memory HTTP hops finish, not a wait for time
const settle = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
const eventually = Effect.fn("test.eventually")(function* (
  check: () => boolean,
  label = "condition",
) {
  for (let attempt = 0; attempt < 2000 && !check(); attempt++) yield* settle;
  expect(check(), label).toBe(true);
});

const syncHits = (network: Network) =>
  network.hits.filter(
    (hit) => hit.origin === "https://laptop.invalid" && hit.path === HISTORY_MIRROR_SYNC_ROUTE,
  ).length;

const inventoryHits = (network: Network) =>
  network.hits.filter(
    (hit) => hit.origin === "https://laptop.invalid" && hit.path === HISTORY_MIRROR_INVENTORY_ROUTE,
  ).length;

const POOL_MIRROR = EnvironmentId.make("synthetic-mirror");
const POOL_OTHER_MIRROR = EnvironmentId.make("synthetic-other-mirror");
const POOL_SESSION = AuthSessionId.make("synthetic-mirror-session");
const POOL_TOKEN = "synthetic-mirror-token";

const poolAdmissionFailure = () =>
  new SqlError.SqlError({
    reason: SqlError.classifySqliteError(
      new SqliteReaderAdmissionError({ reason: "queue-timeout" }),
      {
        message: "SQLite reader admission failed",
        operation: "acquire",
      },
    ),
  });

/**
 * Lets a test act on one source statement: fail it as a busy reader would, or run work first.
 * Everything else reaches the real pooled client unchanged.
 */
type PoolHook = (
  text: string,
  values: ReadonlyArray<unknown>,
) => Effect.Effect<void, SqlError.SqlError> | null;

const poolHookedSql = (sql: SqlClient.SqlClient, hooks: { current: PoolHook | undefined }) =>
  new Proxy(sql, {
    apply(target, thisArg, args: Array<unknown>) {
      const statement = Reflect.apply(target, thisArg, args) as Effect.Effect<
        unknown,
        SqlError.SqlError
      >;
      const strings = args[0];
      const hook = hooks.current;
      if (hook === undefined || !Array.isArray(strings)) return statement;
      const before = hook((strings as ReadonlyArray<string>).join("?"), args.slice(1));
      return before === null ? statement : Effect.andThen(before, statement);
    },
  });

/** Pauses the first statement matching `match` until released; `entered` marks the pause. */
const poolPauseAt = Effect.fn("test.pauseAt")(function* (
  hooks: { current: PoolHook | undefined },
  match: (text: string, values: ReadonlyArray<unknown>) => boolean,
) {
  const entered = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  let paused = false;
  hooks.current = (text, values) => {
    if (paused || !match(text, values)) return null;
    paused = true;
    return Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)));
  };
  return {
    entered: Deferred.await(entered),
    release: Deferred.succeed(release, undefined).pipe(Effect.asVoid),
  };
});

const poolAuthFailures = { current: undefined as Auth.ServerAuthInternalError | undefined };

const poolSourceLayer = (dbPath: string, backgroundQueueTimeoutMs: number) =>
  Layer.mergeAll(
    Layer.succeed(
      ServerSecretStore.ServerSecretStore,
      ServerSecretStore.ServerSecretStore.of({
        get: () => Effect.succeedNone,
        set: () => Effect.void,
        create: () => Effect.void,
        getOrCreateRandom: (_, bytes) => Effect.succeed(new Uint8Array(bytes).fill(7)),
        remove: () => Effect.void,
      }),
    ),
    Layer.mock(Environment.ServerEnvironment)({
      getEnvironmentId: Effect.succeed(EnvironmentId.make("synthetic-source")),
    }),
    Layer.mock(Settings.ServerSettingsService)({
      getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
    }),
    Layer.mock(Auth.EnvironmentAuth)({
      authenticateMcpClient: (request) => {
        if (poolAuthFailures.current !== undefined) return Effect.fail(poolAuthFailures.current);
        return (request.headers.authorization ?? "") === `Bearer ${POOL_TOKEN}`
          ? Effect.succeed({
              sessionId: POOL_SESSION,
              label: "Synthetic",
              access: "read-only",
              peerLink: true,
            })
          : Effect.fail(new Auth.ServerAuthMissingCredentialError({}));
      },
    }),
    Layer.mock(HistoryMirror.HistoryMirror)({}),
    Sqlite.layerFromPath(dbPath, { ...readerPoolOptions(2), backgroundQueueTimeoutMs }),
    Config.layerTest("/unused", { prefix: "jones-history-mirror-pool-" }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

interface PoolSource {
  readonly sql: SqlClient.SqlClient;
  readonly hooks: { current: PoolHook | undefined };
  readonly post: (
    route: string,
    body: unknown,
    context?: Context.Context<never>,
  ) => Effect.Effect<{ status: number; body: any; retryAfter: string | null }>;
}

const withPoolSource = <A, E>(
  use: (source: PoolSource) => Effect.Effect<A, E>,
  backgroundQueueTimeoutMs = 30_000,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "jones-mirror-pool-" });
    const context = yield* Layer.build(
      poolSourceLayer(path.join(directory, "state.sqlite"), backgroundQueueTimeoutMs),
    );
    const sql = Context.get(context, SqlClient.SqlClient);
    const hooks: PoolSource["hooks"] = { current: undefined };
    const web = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          routeLayer.pipe(
            Layer.provide(
              Layer.succeedContext(
                Context.add(context, SqlClient.SqlClient, poolHookedSql(sql, hooks)),
              ),
            ),
            Layer.provide(HttpServer.layerServices),
          ),
          { disableLogger: true },
        ),
      ),
      ({ dispose }) => Effect.promise(dispose),
    );
    const outer = yield* Effect.context<never>();
    const post: PoolSource["post"] = (route, body, requestContext = outer) =>
      Effect.promise(async () => {
        const response = await web.handler(
          new Request(`https://source.invalid${route}`, {
            method: "POST",
            headers: { authorization: `Bearer ${POOL_TOKEN}`, "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
          requestContext,
        );
        return {
          status: response.status,
          body: await response.json(),
          retryAfter: response.headers.get("retry-after"),
        };
      });
    yield* poolSeed(sql);
    poolAuthFailures.current = undefined;
    return yield* use({ sql, hooks, post });
  }).pipe(
    Effect.ensuring(Effect.sync(() => (poolAuthFailures.current = undefined))),
    Effect.scoped,
    Effect.provide(NodeServices.layer),
  );

const poolSeed = Effect.fn("test.seed")(function* (sql: SqlClient.SqlClient) {
  yield* sql`INSERT INTO auth_sessions
    (session_id, subject, scopes, method, client_label, client_device_type, issued_at, expires_at)
    VALUES (${POOL_SESSION}, 'mcp-client', '[]', 'bearer-access-token', 'Synthetic', 'bot',
      ${iso(START)}, '2099-01-01T00:00:00.000Z')`;
  yield* makePeerLinkSourceReadGrants(sql).record(POOL_SESSION);
  for (const [projectId, title] of [
    [P1, "Alpha"],
    [P2, "Private"],
  ] as const)
    yield* sql`INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${projectId}, ${title}, ${"/synthetic/" + projectId}, '[]', ${iso(START)}, ${iso(START)})`;
  yield* poolSetGrant(sql, { allowMirrorSync: true });
});

const poolSetGrant = (
  sql: SqlClient.SqlClient,
  grant: { readonly allowMirrorSync: boolean; readonly excludedProjectIds?: Array<ProjectId> },
) =>
  Effect.gen(function* () {
    const control = makeHistoryMirrorControl(sql);
    const current = yield* control.activeGrant(POOL_SESSION);
    const result = yield* control.setGrant({
      sessionId: POOL_SESSION,
      expectedRevision: current?.revision ?? 0,
      allowMirrorSync: grant.allowMirrorSync,
      allowOfflineMirrorRead: false,
      excludedProjectIds: grant.excludedProjectIds ?? [],
      offlineRetentionDays: 7,
    });
    expect(result).not.toBe("conflict");
  });

const poolInsertThread = (
  sql: SqlClient.SqlClient,
  input: { readonly id: string; readonly projectId?: ProjectId; readonly at: number },
) =>
  sql`INSERT INTO orchestration_v2_projection_threads
    (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
     created_at, updated_at, archived_at, deleted_at, payload_json)
    VALUES (${input.id}, ${input.projectId ?? P1}, ${"Thread " + input.id}, 'codex', 'full-access',
      'default', ${iso(START)}, ${iso(input.at)}, NULL, NULL,
      ${json({ createdBy: "user", creationSource: "web", modelSelection: { model: "synthetic" } })})`;

const poolInsertMessages = (
  sql: SqlClient.SqlClient,
  threadId: string,
  count: number,
  text: (index: number) => string = (index) => `message ${index}`,
) =>
  sql.withTransaction(
    Effect.forEach(
      Array.from({ length: count }, (_, index) => index),
      (index) =>
        sql`INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
          VALUES (${`${threadId}-m${String(index).padStart(5, "0")}`}, ${threadId}, 'run-1',
            ${index % 2 === 0 ? "user" : "assistant"}, 0, ${iso(START + index * 1000)},
            ${iso(START + index * 1000)}, ${json({ text: text(index), attachments: [] })})`,
      { discard: true },
    ),
  );

const poolSyncBody = (overrides: Record<string, unknown> = {}) => ({
  mirrorEnvironmentId: POOL_MIRROR,
  mode: "snapshot",
  cursor: null,
  since: null,
  ...overrides,
});
const poolInventoryBody = { mirrorEnvironmentId: POOL_MIRROR, after: null };

/** A poolTraced request context: the handler's statements record which connection served them. */
const poolTraced = Effect.gen(function* () {
  const { queries, trace } = traceSqlRouting();
  const context = yield* trace(Effect.context<never>());
  return { queries, context };
});
const poolWrites = (queries: ReadonlyArray<{ query: string; connection: unknown }>) =>
  queries.filter((entry) => entry.connection !== "reader");

describe("thread history mirror across synthetic environments", () => {
  it.effect(
    "is off until granted, honours exclusions, then syncs snapshots, deltas and rollbacks",
    () =>
      Effect.gen(function* () {
        const { laptop, mirror, mirrorSession, subscribe } = yield* world();
        yield* subscribe();
        // Default off: the source refuses, and nothing is stored.
        expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("revoked");
        expect(NodeFS.existsSync(replicaPath(mirror.stateDir, laptop.id))).toBe(false);
        expect((yield* subscription(mirror, laptop))?.syncState).toBe("revoked");

        yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true, excludedProjectIds: [P2] });
        yield* subscribe();
        expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
        expect(threadIds(yield* listLocal(mirror, laptop))).toEqual(["t-alpha", "t-beta"]);
        expect(mirror.secrets.has(mirrorKeyName(laptop.id))).toBe(true);

        // Delta: a new message arrives and only it needs fetching.
        yield* TestClock.adjust("5 minutes");
        const later = (yield* Clock.currentTimeMillis) - 1000;
        yield* insertMessage(laptop, {
          id: "m-beta-2",
          threadId: "t-beta",
          role: "assistant",
          text: "Beta answer arrives later",
          at: later,
        });
        expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
        const beta = yield* readLocal(mirror, laptop, { threadId: "t-beta" });
        expect(beta.items.map((entry) => entry.text)).toContain("Beta answer arrives later");

        // Rollback: the source is restored from a backup (new epoch) without t-beta's row.
        yield* sourceSql(
          laptop,
          (sql) => sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = 't-beta'`,
        );
        laptop.secrets.delete(SOURCE_EPOCH_NAME);
        yield* TestClock.adjust("5 minutes");
        expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
        expect(threadIds(yield* listLocal(mirror, laptop))).toEqual(["t-alpha"]);
      }),
  );

  it.effect("applies tombstones, purges by inventory and tightens exclusions", () =>
    Effect.gen(function* () {
      const { laptop, mirror, mirrorSession, subscribe } = yield* world();
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true });
      yield* subscribe();
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      expect(threadIds(yield* listLocal(mirror, laptop))).toEqual([
        "t-alpha",
        "t-beta",
        "t-private",
      ]);

      yield* TestClock.adjust("5 minutes");
      yield* touchThread(laptop, "t-beta", (yield* Clock.currentTimeMillis) - 1000, "deleted");
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      expect(threadIds(yield* listLocal(mirror, laptop))).not.toContain("t-beta");

      // A row the tombstone window missed is reconciled by the next inventory.
      yield* sourceSql(
        laptop,
        (sql) => sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = 't-private'`,
      );
      yield* TestClock.adjust("25 hours");
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      expect(threadIds(yield* listLocal(mirror, laptop))).toEqual(["t-alpha"]);

      // Tightening the grant removes the newly excluded project on the next sync.
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true, excludedProjectIds: [P1] });
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      expect(threadIds(yield* listLocal(mirror, laptop))).toEqual([]);
    }),
  );

  it.effect(
    "regression: a snapshot longer than one burst continues before it reconciles or turns fresh",
    () =>
      Effect.gen(function* () {
        const { network, laptop, mirror, mirrorSession, subscribe } = yield* world();
        yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true });
        // More than 100 pages of 10, older than the seeded threads so they page first.
        const BULK = 1_020;
        yield* sourceSql(
          laptop,
          (
            sql,
          ) => sql`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${BULK - 1})
            INSERT INTO orchestration_v2_projection_threads
              (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
               created_at, updated_at, archived_at, deleted_at, payload_json)
            SELECT printf('t-bulk-%04d', i), ${P1}, printf('Bulk %d', i), 'codex', 'full-access',
              'default', ${iso(START)}, ${iso(START)}, NULL, NULL,
              ${json({ createdBy: "user", creationSource: "web", modelSelection: { model: "synthetic" } })}
            FROM n`,
        );
        yield* subscribe();

        // One burst: 100 pages, then it stops without an inventory and without calling it fresh.
        expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("syncing");
        expect(syncHits(network)).toBe(100);
        expect(inventoryHits(network)).toBe(0);
        const partial = yield* subscription(mirror, laptop);
        expect(partial).toMatchObject({
          syncState: "syncing",
          lastSyncedAt: null,
          leaseExpiresAt: null,
          lastError: null,
          threadCount: 1_000,
        });
        // A partial first copy is not served as the source's history.
        expect((yield* Effect.flip(listLocal(mirror, laptop))).code).toBe("orchestration_error");

        // The next burst finishes the round, reconciles once and only then turns fresh.
        expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
        expect(inventoryHits(network)).toBe(1);
        // The snapshot left nothing for the inventory to refetch.
        expect(syncHits(network)).toBe(103);
        const done = yield* subscription(mirror, laptop);
        expect(done?.syncState).toBe("fresh");
        expect(done?.lastSyncedAt).not.toBeNull();
        expect(done?.threadCount).toBe(BULK + 3);
      }),
  );

  it.effect(
    "regression: reconcile asks again for threads a budget cut from a targeted page, then stops",
    () =>
      Effect.gen(function* () {
        const { network, laptop, mirror, mirrorSession, subscribe } = yield* world();
        yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true });
        yield* subscribe();
        expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");

        // Older than any delta window, so only the next inventory finds them. Each of these
        // exceeds the page size the mirror asks for, so a targeted page returns one at a time.
        const big = ["t-big-0", "t-big-1", "t-big-2", "t-big-3"];
        for (const id of big)
          yield* insertThread(laptop, {
            id,
            projectId: P1,
            title: `${id} ${"b".repeat(3 * 1024 * 1024)}`,
            at: START,
          });
        // The inventory also lists a ghost the source never exports, as when a thread is deleted
        // between the inventory and the targeted pages.
        const targeted: Array<ReadonlyArray<string>> = [];
        const serve = network.handlers.get(laptop.origin)!;
        network.handlers.set(laptop.origin, async (request, clock) => {
          const path = new URL(request.url).pathname;
          if (path === HISTORY_MIRROR_SYNC_ROUTE) {
            const body = (await request.clone().json()) as {
              readonly threadIds?: ReadonlyArray<string>;
            };
            if (body.threadIds !== undefined) targeted.push(body.threadIds);
          }
          const response = await serve(request, clock);
          if (path !== HISTORY_MIRROR_INVENTORY_ROUTE || !response.ok) return response;
          const page = (await response.json()) as {
            readonly entries: ReadonlyArray<HistoryMirrorInventoryEntry>;
          };
          const entries = [
            ...page.entries,
            { threadId: ThreadId.make("t-ghost"), updatedAt: iso(START) },
          ].toSorted((left, right) => (left.threadId < right.threadId ? -1 : 1));
          return Response.json({ ...page, entries, digest: inventoryDigest(entries) });
        });

        yield* TestClock.adjust("25 hours");
        expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
        // Each retry asks only for what is still missing; an empty answer ends the batch.
        expect(targeted).toEqual([
          [...big, "t-ghost"],
          ["t-big-1", "t-big-2", "t-big-3", "t-ghost"],
          ["t-big-2", "t-big-3", "t-ghost"],
          ["t-big-3", "t-ghost"],
          ["t-ghost"],
        ]);
        const listed = threadIds(yield* listLocal(mirror, laptop));
        for (const id of big) expect(listed).toContain(id);
        expect(listed).not.toContain("t-ghost");
      }),
  );

  it.effect("never stores webhook tokens, side chats or system messages", () =>
    Effect.gen(function* () {
      const { laptop, mirror, mirrorSession, subscribe } = yield* world();
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true });
      yield* subscribe();
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      const bytes = replicaBytes(mirror, laptop);
      expect(bytes.length).toBeGreaterThan(0);
      expect(bytes.includes(Buffer.from("needle migration"))).toBe(true);
      for (const secret of [WEBHOOK_SECRET, SIDECHAT_CANARY, "SYSTEM_ONLY_TEXT"])
        expect(bytes.includes(Buffer.from(secret))).toBe(false);
      const alpha = yield* readLocal(mirror, laptop, {
        threadId: "t-alpha",
        maxCharsPerItem: 20000,
      });
      expect(alpha.items.some((entry) => entry.text?.includes("[withheld]") === true)).toBe(true);
    }),
  );

  it.effect("falls back only when the peer is unreachable, with provenance and paging", () =>
    Effect.gen(function* () {
      const { laptop, mirror, mirrorSession, subscribe } = yield* world();
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true });
      yield* subscribe();
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      const service = Option.some(mirror.mirror);
      const readParams = { threadId: "t-alpha" };
      const liveAnswer = { thread: { threadId: "t-alpha" }, items: [] };
      const unreachable = peerTransportFailures.unreachable("The synthetic laptop is asleep.");

      const live = yield* routeRead({
        name: "t3_thread_read",
        target: laptop.id,
        params: readParams,
        mirror: service,
        live: () => Effect.succeed(liveAnswer),
      });
      expect(live).toMatchObject({ historyProvenance: { source: "live", readOnly: false } });

      const fallback = (yield* routeRead({
        name: "t3_thread_read",
        target: laptop.id,
        params: readParams,
        mirror: service,
        live: () => Effect.fail(unreachable),
      })) as OrchestratorMcpThreadReadResult;
      expect(fallback.historyProvenance).toMatchObject({
        source: "mirror",
        readOnly: true,
        authoritativeEnvironmentId: laptop.id,
        mirrorEnvironmentId: mirror.id,
      });
      const long = fallback.items.find((entry) => entry.textTruncated)!;
      expect(long).toBeDefined();
      const next = (yield* routeRead({
        name: "t3_thread_read",
        target: laptop.id,
        params: { ...readParams, itemId: long.itemId, textOffset: long.nextTextOffset },
        mirror: service,
        live: () => Effect.fail(unreachable),
      })) as OrchestratorMcpThreadReadResult;
      expect(next.items).toHaveLength(1);
      expect(next.items[0]!.itemId).toBe(long.itemId);
      const full = `Hook: https://example.invalid/api/hooks/task-1/[withheld]\n${LONG_REPLY}`;
      const offset = long.nextTextOffset!;
      expect(next.items[0]!.text).toBe(full.slice(offset, offset + 500));

      // `live` never falls back, and online refusals are the source's answer.
      const liveOnly = yield* Effect.flip(
        routeRead({
          name: "t3_thread_read",
          target: laptop.id,
          params: { ...readParams, historySource: "live" },
          mirror: service,
          live: () => Effect.fail(unreachable),
        }),
      );
      expect(liveOnly).toBe(unreachable);
      for (const refusal of [
        new OrchestratorMcpFailure({ code: "capability_denied", message: "denied" }),
        new OrchestratorMcpFailure({ code: "thread_not_found", message: "missing" }),
      ]) {
        const failure = yield* Effect.flip(
          routeRead({
            name: "t3_thread_read",
            target: laptop.id,
            params: readParams,
            mirror: service,
            live: () => Effect.fail(refusal),
          }),
        );
        expect(failure).toBe(refusal);
      }
      // `mirror` never asks the source; activity is not mirrored.
      let asked = false;
      const forced = (yield* routeRead({
        name: "t3_thread_list",
        target: laptop.id,
        params: { historySource: "mirror" },
        mirror: service,
        live: () => Effect.sync(() => ((asked = true), {})),
      })) as OrchestratorMcpThreadListResult;
      expect(asked).toBe(false);
      expect(forced.historyProvenance?.source).toBe("mirror");
      const activity = yield* Effect.flip(
        routeRead({
          name: "t3_thread_read",
          target: laptop.id,
          params: { ...readParams, view: "activity", historySource: "mirror" },
          mirror: service,
          live: () => Effect.succeed({}),
        }),
      );
      expect(activity.code).toBe("invalid_request");
      const searched = (yield* routeRead({
        name: "t3_thread_search",
        target: laptop.id,
        params: { query: "needle" },
        mirror: service,
        live: () => Effect.fail(unreachable),
      })) as { readonly matches: ReadonlyArray<{ readonly threadId: string }> };
      expect(searched.matches.map((match) => match.threadId)).toContain("t-alpha");
      // Writes never reach the mirror.
      for (const tool of [
        "t3_thread_send",
        "t3_thread_update",
        "t3_thread_wait",
        "t3_thread_launch",
      ])
        expect(isMirrorReadTool(tool)).toBe(false);
      // An unknown source with no mirror keeps the original transport failure.
      const other = yield* Effect.flip(
        routeRead({
          name: "t3_thread_list",
          target: EnvironmentId.make("synthetic-unmirrored"),
          params: {},
          mirror: service,
          live: () => Effect.fail(unreachable),
        }),
      );
      expect(other).toBe(unreachable);
    }),
  );

  it.effect("purges on revocation, unlink and lease expiry", () =>
    Effect.gen(function* () {
      const { network, laptop, mirror, mirrorSession, subscribe } = yield* world();
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true, offlineRetentionDays: 2 });
      yield* subscribe();
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");

      // Lease expiry: offline past the retention the source granted.
      network.offline.add(laptop.origin);
      yield* TestClock.adjust("1 day");
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("offline_source");
      expect(threadIds(yield* listLocal(mirror, laptop))).toContain("t-alpha");
      yield* TestClock.adjust("2 days");
      expect((yield* Effect.flip(listLocal(mirror, laptop))).code).toBe("orchestration_error");
      expect(NodeFS.existsSync(replicaPath(mirror.stateDir, laptop.id))).toBe(false);
      expect(mirror.secrets.has(mirrorKeyName(laptop.id))).toBe(false);

      // Revocation: the source answers 401 and the mirror purges.
      network.offline.delete(laptop.origin);
      yield* subscribe();
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      yield* revokeSession(laptop, mirrorSession);
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("revoked");
      expect(NodeFS.existsSync(replicaPath(mirror.stateDir, laptop.id))).toBe(false);

      // Unlink: the link is gone here, so is the replica.
      const again = yield* link(mirror, laptop);
      yield* setGrant(laptop, again, { allowMirrorSync: true });
      yield* subscribe();
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      mirror.links.delete(laptop.id);
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("purged");
      expect(NodeFS.existsSync(replicaPath(mirror.stateDir, laptop.id))).toBe(false);
    }),
  );

  /** Holds the source's next answer on `path` until released, after it was computed there. */
  const holdAnswer = (network: Network, node: Node, path: string) => {
    const handler = network.handlers.get(node.origin)!;
    const gate = Promise.withResolvers<void>();
    const state = { held: false, release: () => gate.resolve() };
    network.handlers.set(node.origin, async (request, clock) => {
      const response = await handler(request, clock);
      if (!state.held && new URL(request.url).pathname === path) {
        state.held = true;
        await gate.promise;
      }
      return response;
    });
    return state;
  };

  it.effect.each([
    { phase: "a page", path: HISTORY_MIRROR_SYNC_ROUTE },
    { phase: "the inventory", path: HISTORY_MIRROR_INVENTORY_ROUTE },
  ])("leaves nothing behind when it is turned off while $phase is on its way", ({ path }) =>
    Effect.gen(function* () {
      const { network, laptop, mirror, mirrorSession, subscribe } = yield* world();
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true });
      yield* subscribe();
      const held = holdAnswer(network, laptop, path);
      const syncing = yield* Effect.forkChild(mirror.mirror.syncOnce(laptop.id));
      yield* eventually(() => held.held, "held answer");
      yield* mirror.mirror.setSubscription({ sourceEnvironmentId: laptop.id, enabled: false });
      expect(NodeFS.existsSync(replicaPath(mirror.stateDir, laptop.id))).toBe(false);
      held.release();
      expect(yield* Fiber.join(syncing)).toBe("disabled");

      expect(NodeFS.existsSync(replicaPath(mirror.stateDir, laptop.id))).toBe(false);
      expect(mirror.secrets.has(mirrorKeyName(laptop.id))).toBe(false);
      expect(yield* subscription(mirror, laptop)).toMatchObject({
        enabled: false,
        syncState: "idle",
        lastSyncedAt: null,
        leaseExpiresAt: null,
        threadCount: 0,
      });

      // Turned on again, it copies everything rather than carrying on from the stale cursor.
      yield* subscribe();
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      expect(threadIds(yield* listLocal(mirror, laptop))).toEqual([
        "t-alpha",
        "t-beta",
        "t-private",
      ]);
    }),
  );

  it.effect("recopies from the start when it is cleared while a page is on its way", () =>
    Effect.gen(function* () {
      const { network, laptop, mirror, mirrorSession, subscribe } = yield* world();
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true });
      yield* subscribe();
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      // The next page carries only what changed since then.
      yield* touchThread(laptop, "t-beta", START + 60_000, "touch");
      const held = holdAnswer(network, laptop, HISTORY_MIRROR_SYNC_ROUTE);
      const syncing = yield* Effect.forkChild(mirror.mirror.syncOnce(laptop.id));
      yield* eventually(() => held.held, "held answer");
      expect(yield* mirror.mirror.purge(laptop.id, "purged")).toBe(true);
      held.release();
      expect(yield* Fiber.join(syncing)).toBe("purged");
      expect(NodeFS.existsSync(replicaPath(mirror.stateDir, laptop.id))).toBe(false);
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      expect(threadIds(yield* listLocal(mirror, laptop))).toEqual([
        "t-alpha",
        "t-beta",
        "t-private",
      ]);
    }),
  );

  it.effect("runs one sync of a source at a time, so an older answer never lands last", () =>
    Effect.gen(function* () {
      const { network, laptop, mirror, mirrorSession, subscribe } = yield* world();
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true });
      yield* subscribe();
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      const rewrite = (text: string) =>
        Effect.gen(function* () {
          const at = (yield* Clock.currentTimeMillis) - 1000;
          yield* sourceSql(
            laptop,
            (sql) => sql`UPDATE orchestration_v2_projection_messages
              SET payload_json = ${json({ text, attachments: [] })}, updated_at = ${iso(at)}
              WHERE message_id = 'm-beta-1'`,
          );
          yield* touchThread(laptop, "t-beta", at, "touch");
        });

      yield* TestClock.adjust("5 minutes");
      yield* rewrite("Older wording");
      // The worker's sync has its answer on the way when "Sync now" starts another.
      const held = holdAnswer(network, laptop, HISTORY_MIRROR_SYNC_ROUTE);
      const worker = yield* Effect.forkChild(mirror.mirror.syncOnce(laptop.id));
      yield* eventually(() => held.held, "held answer");
      const asked = syncHits(network);
      yield* TestClock.adjust("10 seconds");
      yield* rewrite("Newer wording");
      yield* touchThread(laptop, "t-alpha", yield* Clock.currentTimeMillis, "deleted");
      const now = yield* Effect.forkChild(mirror.mirror.syncNow(laptop.id));
      for (let turn = 0; turn < 200; turn++) yield* settle;
      expect(syncHits(network)).toBe(asked);
      held.release();
      expect(yield* Fiber.join(worker)).toBe("fresh");
      expect((yield* Fiber.join(now)).syncState).toBe("fresh");

      const beta = yield* readLocal(mirror, laptop, { threadId: "t-beta" });
      expect(beta.items.map((entry) => entry.text)).toEqual(["Newer wording"]);
      expect(threadIds(yield* listLocal(mirror, laptop))).toEqual(["t-beta", "t-private"]);
    }),
  );

  it.effect("deletes a copy that was turned off but left on disk", () =>
    Effect.gen(function* () {
      const { laptop, mirror, mirrorSession, subscribe } = yield* world();
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true });
      yield* subscribe();
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      // Only the switch was saved: the server stopped before it deleted the copy.
      yield* sourceSql(mirror, (sql) =>
        makeHistoryMirrorControl(sql).setSubscription({
          sourceEnvironmentId: laptop.id,
          enabled: false,
        }),
      );
      expect(NodeFS.existsSync(replicaPath(mirror.stateDir, laptop.id))).toBe(true);
      const worker = yield* Effect.forkChild(mirror.mirror.run);
      yield* eventually(
        () => !NodeFS.existsSync(replicaPath(mirror.stateDir, laptop.id)),
        "left-over copy deleted",
      );
      yield* eventually(() => !mirror.secrets.has(mirrorKeyName(laptop.id)), "key deleted");
      yield* Fiber.interrupt(worker);
    }),
  );

  it.effect("syncs the other sources when a copy that was turned off cannot be deleted", () =>
    Effect.gen(function* () {
      const { laptop, mirror, mini, mirrorSession, subscribe } = yield* world();
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true });
      yield* sourceSql(mirror, (sql) =>
        makeHistoryMirrorControl(sql).setSubscription({
          sourceEnvironmentId: mini.id,
          enabled: false,
        }),
      );
      yield* subscribe();
      // Deleting a file never removes a directory in its place.
      const stuck = replicaPath(mirror.stateDir, mini.id);
      NodeFS.mkdirSync(stuck, { recursive: true });
      const worker = yield* Effect.forkChild(mirror.mirror.run);
      for (let turn = 0; turn < 2000; turn++) {
        if ((yield* subscription(mirror, laptop))?.syncState === "fresh") break;
        yield* settle;
      }
      expect((yield* subscription(mirror, laptop))?.syncState).toBe("fresh");
      expect((yield* subscription(mirror, mini))?.lastError).toContain("could not be deleted");
      expect(NodeFS.existsSync(stuck)).toBe(true);
      // The same with only a file beside it stuck: the copy itself stays, so a later pass retries.
      NodeFS.rmdirSync(stuck);
      NodeFS.writeFileSync(stuck, "");
      NodeFS.mkdirSync(`${stuck}-journal`);
      yield* TestClock.adjust("10 minutes");
      for (let turn = 0; turn < 20; turn++) yield* settle;
      expect(NodeFS.existsSync(stuck)).toBe(true);
      NodeFS.rmdirSync(`${stuck}-journal`);
      yield* TestClock.adjust("10 minutes");
      yield* eventually(() => !NodeFS.existsSync(stuck), "left-over copy deleted");
      yield* Fiber.interrupt(worker);
    }),
  );

  it.effect("syncs the other sources when a corrupt copy cannot be deleted", () =>
    Effect.gen(function* () {
      const { laptop, mirror, mini, mirrorSession, subscribe } = yield* world();
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true });
      // Listed first, and without a lease, so the worker reads this copy before any sync.
      yield* sourceSql(mirror, (sql) =>
        makeHistoryMirrorControl(sql).setSubscription({
          sourceEnvironmentId: mini.id,
          enabled: true,
        }),
      );
      yield* subscribe();
      const path = replicaPath(mirror.stateDir, mini.id);
      const { replica } = Replica.open(mirror.stateDir, mini.id);
      const failing = Object.assign(Object.create(Replica.prototype) as Replica, {
        path: replica.path,
        meta: () => {
          throw new ReplicaCorruptError("synthetic");
        },
        destroy: () => {
          throw new Error("EPERM");
        },
      });
      replica.close();
      const open = Replica.open;
      Replica.open = (stateDir, source) =>
        source === mini.id ? { replica: failing, rebuilt: false } : open(stateDir, source);
      yield* Effect.addFinalizer(() => Effect.sync(() => void (Replica.open = open)));
      const listed = yield* subscription(mirror, mini);
      expect(listed).toMatchObject({ lastSyncedAt: null, threadCount: 0 });
      expect(yield* mirror.mirror.syncOnce(mini.id)).toBe("error");
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      expect(NodeFS.existsSync(path)).toBe(true);
    }),
  );

  it.effect("does not call a lost copy fresh while its cursor cannot be reset", () =>
    Effect.gen(function* () {
      const { laptop, mirror, mirrorSession, subscribe } = yield* world();
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true });
      yield* subscribe();
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      const path = replicaPath(mirror.stateDir, laptop.id);
      for (const suffix of ["", "-wal", "-shm"]) NodeFS.rmSync(path + suffix, { force: true });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const restored = yield* HistoryMirror.make.pipe(Effect.provideContext(mirror.context));
          // No file, so no copy: the saved row must not call it fresh.
          const missing = (yield* restored.listSubscriptions)[0];
          expect(missing).toMatchObject({ syncState: "idle", lastSyncedAt: null, threadCount: 0 });
          yield* sourceSql(
            mirror,
            (sql) => sql`CREATE TRIGGER refuse_reset
              BEFORE UPDATE ON jones_history_mirror_subscriptions
              WHEN NEW.cursor_json IS NULL AND OLD.cursor_json IS NOT NULL
              BEGIN SELECT RAISE(ABORT, 'synthetic'); END`,
          );
          expect(yield* restored.syncOnce(laptop.id)).toBe("error");
          expect(yield* restored.syncOnce(laptop.id)).toBe("error");
          yield* sourceSql(mirror, (sql) => sql`DROP TRIGGER refuse_reset`);
          expect(yield* restored.syncOnce(laptop.id)).toBe("fresh");
          const listed = yield* listLocal({ ...mirror, mirror: restored }, laptop);
          expect(threadIds(listed)).toEqual(["t-alpha", "t-beta", "t-private"]);
        }),
      );
    }),
  );

  it.effect("copies every thread again when its file is gone, not only the newest changes", () =>
    Effect.gen(function* () {
      const { laptop, mirror, mirrorSession, subscribe } = yield* world();
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true });
      yield* subscribe();
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      // A restored backup holds the subscription and its cursor, never the copy itself.
      const path = replicaPath(mirror.stateDir, laptop.id);
      for (const suffix of ["", "-wal", "-shm"]) NodeFS.rmSync(path + suffix, { force: true });
      yield* TestClock.adjust("1 hour");
      yield* Effect.scoped(
        Effect.gen(function* () {
          const restored = yield* HistoryMirror.make.pipe(Effect.provideContext(mirror.context));
          expect(yield* restored.syncOnce(laptop.id)).toBe("fresh");
          const listed = yield* listLocal({ ...mirror, mirror: restored }, laptop);
          expect(threadIds(listed)).toEqual(["t-alpha", "t-beta", "t-private"]);
        }),
      );
    }),
  );

  it.effect("reports no copy, not an empty one, when a corrupt file was just replaced", () =>
    Effect.gen(function* () {
      const { network, laptop, mirror, mirrorSession, subscribe } = yield* world();
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true });
      yield* subscribe();
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      network.offline.add(laptop.origin);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const fresh = yield* HistoryMirror.make.pipe(Effect.provideContext(mirror.context));
          const path = replicaPath(mirror.stateDir, laptop.id);
          NodeFS.writeFileSync(path, Buffer.alloc(16_384, 0x5a));
          for (const suffix of ["-wal", "-shm"]) NodeFS.rmSync(path + suffix, { force: true });
          for (let attempt = 0; attempt < 2; attempt++) {
            const refusal = yield* Effect.flip(listLocal({ ...mirror, mirror: fresh }, laptop));
            expect(refusal.code).toBe("orchestration_error");
          }
          expect(yield* fresh.syncOnce(laptop.id)).toBe("offline_source");
          expect((yield* fresh.listSubscriptions)[0]?.lastSyncedAt).toBe(null);
        }),
      );
    }),
  );

  it.effect("lets the source's retention end a copy whose first round never finished", () =>
    Effect.gen(function* () {
      const { network, laptop, mirror, mirrorSession, subscribe } = yield* world();
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true, offlineRetentionDays: 2 });
      for (let index = 0; index < 60; index++)
        yield* insertThread(laptop, {
          id: `t-more-${index}`,
          projectId: P1,
          title: `More ${index}`,
          at: START + 6000 + index,
        });
      yield* subscribe();
      // The source answers one page, then goes away.
      const handler = network.handlers.get(laptop.origin)!;
      network.handlers.set(laptop.origin, async (request, clock) => {
        const response = await handler(request, clock);
        network.offline.add(laptop.origin);
        return response;
      });
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("offline_source");
      expect((yield* subscription(mirror, laptop))?.threadCount).toBeGreaterThan(0);
      yield* TestClock.adjust("1 day");
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("offline_source");
      yield* TestClock.adjust("2 days");
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("purged");
      expect(NodeFS.existsSync(replicaPath(mirror.stateDir, laptop.id))).toBe(false);
    }),
  );

  it.effect("ends an unfinished copy by its retention while the source answers but refuses", () =>
    Effect.gen(function* () {
      const { network, laptop, mirror, mirrorSession, subscribe } = yield* world();
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true, offlineRetentionDays: 1 });
      for (let index = 0; index < 60; index++)
        yield* insertThread(laptop, {
          id: `t-more-${index}`,
          projectId: P1,
          title: `More ${index}`,
          at: START + 6000 + index,
        });
      yield* subscribe();
      const handler = network.handlers.get(laptop.origin)!;
      let answers = 0;
      network.handlers.set(laptop.origin, (request, clock) =>
        answers++ === 0
          ? handler(request, clock)
          : Promise.resolve(Response.json({ error: "busy" }, { status: 503 })),
      );
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("error");
      expect((yield* subscription(mirror, laptop))?.threadCount).toBeGreaterThan(0);
      yield* TestClock.adjust("2 days");
      const worker = yield* Effect.forkChild(mirror.mirror.run);
      // The next attempt opens a new, empty file; the old one is gone.
      yield* eventually(() => answers >= 3, "another refused attempt");
      yield* settle;
      expect((yield* subscription(mirror, laptop))?.threadCount).toBe(0);
      yield* Fiber.interrupt(worker);
    }),
  );

  it.effect("counts each evicted thread once, however often the inventory brings it back", () =>
    Effect.gen(function* () {
      const { network, laptop, mirror, mirrorSession, subscribe } = yield* world();
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true });
      for (let index = 0; index < 3; index++)
        yield* insertThread(laptop, {
          id: `t-archived-${index}`,
          projectId: P1,
          title: `Archived ${index}`,
          at: START,
          archivedAt: iso(START),
        });
      // Nothing fits, so every archived thread goes.
      yield* subscribe(1);
      const evicted = Effect.gen(function* () {
        yield* mirror.mirror.syncOnce(laptop.id);
        return (yield* subscription(mirror, laptop))?.evictedThreadCount;
      });
      expect(yield* evicted).toBe(3);
      yield* TestClock.adjust("1 hour");
      expect(yield* evicted).toBe(3);
      yield* TestClock.adjust("1 day");
      const asked = syncHits(network);
      expect(yield* evicted).toBe(3);
      // The inventory lists them again; fetching them would only evict them again.
      expect(syncHits(network)).toBe(asked + 1);
      // With room again, the next inventory brings them back for good.
      yield* subscribe(64 * 1024 * 1024);
      yield* TestClock.adjust("1 day");
      expect(yield* evicted).toBe(0);
      expect(threadIds(yield* listLocal(mirror, laptop))).toContain("t-archived-0");
    }),
  );

  it.effect("brings back the text of a settled thread once there is room", () =>
    Effect.gen(function* () {
      const { laptop, mirror, mirrorSession, subscribe } = yield* world();
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true });
      yield* insertThread(laptop, {
        id: "t-settled",
        projectId: P1,
        title: "Settled",
        at: START,
        payload: { settledAt: iso(START) },
      });
      const texts = ["question", "first answer", "second answer"];
      for (const [index, text] of texts.entries())
        yield* insertMessage(laptop, {
          id: `m-settled-${index}`,
          threadId: "t-settled",
          role: index === 0 ? "user" : "assistant",
          text,
          at: START + 6000 + index,
        });
      const stored = () => {
        const { replica } = Replica.open(mirror.stateDir, laptop.id);
        const rows = replica.items("t-settled", { kind: "newest", before: 1e9, limit: 10 });
        replica.close();
        return rows.map((row) => row.text);
      };
      yield* subscribe(1);
      yield* mirror.mirror.syncOnce(laptop.id);
      expect(stored()).toEqual(["question", null, null]);
      yield* subscribe(64 * 1024 * 1024);
      yield* TestClock.adjust("1 day");
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      expect(stored()).toEqual(texts);
    }),
  );

  it.effect("starts over when a read replaces a corrupt copy while an answer is on its way", () =>
    Effect.gen(function* () {
      const { network, laptop, mirror, mirrorSession, subscribe } = yield* world();
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true });
      yield* subscribe();
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      yield* touchThread(laptop, "t-beta", START + 60_000, "touch");
      const held = holdAnswer(network, laptop, HISTORY_MIRROR_SYNC_ROUTE);
      const syncing = yield* Effect.forkChild(mirror.mirror.syncOnce(laptop.id));
      yield* eventually(() => held.held, "held answer");
      const db = new NodeSqlite.DatabaseSync(replicaPath(mirror.stateDir, laptop.id), {
        defensive: false,
      });
      db.exec("UPDATE mirror_messages_fts_data SET block = x'00ff00ff00ff00ff'");
      db.close();
      const searched = yield* Effect.exit(
        mirror.mirror.mirrorRead(laptop.id, {
          type: "search",
          input: { query: "needle" },
        } as HistoryMirror.MirrorOperation),
      );
      expect(searched._tag).toBe("Failure");
      held.release();
      expect(yield* Fiber.join(syncing)).toBe("error");
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      expect(threadIds(yield* listLocal(mirror, laptop))).toEqual([
        "t-alpha",
        "t-beta",
        "t-private",
      ]);
    }),
  );

  it.effect("keeps the replica when the source is busy authenticating, then syncs again", () =>
    Effect.gen(function* () {
      const { network, laptop, mirror, mirrorSession, subscribe } = yield* world();
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true });
      yield* subscribe();
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      // Session validation could not get a reader: the source answers 503, never 401/403.
      network.authFailures.set(
        laptop.origin,
        new Auth.ServerAuthSessionCredentialValidationError({
          cause: new SqlError.SqlError({
            reason: SqlError.classifySqliteError(
              new SqliteReaderAdmissionError({ reason: "queue-timeout" }),
              {
                message: "SQLite reader admission failed",
                operation: "acquire",
              },
            ),
          }),
        }),
      );
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("error");
      expect((yield* subscription(mirror, laptop))?.syncState).toBe("error");
      expect(NodeFS.existsSync(replicaPath(mirror.stateDir, laptop.id))).toBe(true);
      expect(threadIds(yield* listLocal(mirror, laptop))).toContain("t-alpha");
      expect(mirror.secrets.has(mirrorKeyName(laptop.id))).toBe(true);
      network.authFailures.delete(laptop.origin);
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
    }),
  );

  it.effect("serves an authorized third peer through a source-signed ticket only", () =>
    Effect.gen(function* () {
      const { network, laptop, mirror, mini, peerD, mirrorSession, miniSession, subscribe } =
        yield* world();
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true });
      yield* setGrant(laptop, miniSession, {
        allowOfflineMirrorRead: true,
        excludedProjectIds: [P2],
      });
      yield* subscribe();
      // Each call renews its link there. A mirror that kept the old end would purge itself on it.
      const renewed = iso(START + 40 * DAY);
      network.linkExpiresAt = DateTime.makeUnsafe(renewed);
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      expect([...mirror.linkEnds]).toEqual([[laptop.id, renewed]]);
      for (const reader of [mini, peerD]) yield* reader.mirror.setRoute(laptop.id, mirror.id, true);
      expect(yield* mini.mirror.refreshTicket(laptop.id)).toBe(true);
      expect([...mini.linkEnds]).toEqual([[laptop.id, renewed]]);
      // Peer D has a link but no offline-read grant: no ticket.
      expect(yield* peerD.mirror.refreshTicket(laptop.id)).toBe(false);

      network.offline.add(laptop.origin);
      const viaRoute = yield* listLocal(mini, laptop);
      expect(threadIds(viaRoute)).toEqual(["t-alpha", "t-beta"]);
      expect(viaRoute.historyProvenance).toMatchObject({ source: "mirror", readOnly: true });
      expect(mini.linkEnds.get(mirror.id)).toBe(renewed);
      expect((yield* Effect.flip(listLocal(peerD, laptop))).code).toBe("capability_denied");

      // Revoking Mini at the source reaches the mirror on its next sync; the old ticket fails.
      network.offline.delete(laptop.origin);
      yield* revokeSession(laptop, miniSession);
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      network.offline.add(laptop.origin);
      expect((yield* Effect.flip(listLocal(mini, laptop))).code).toBe("capability_denied");
    }),
  );

  it.effect("evicts within the byte budget and rebuilds a corrupt replica", () =>
    Effect.gen(function* () {
      const { laptop, mirror, mirrorSession, subscribe } = yield* world();
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true });
      for (let index = 0; index < 6; index++) {
        const id = `t-archived-${index}`;
        yield* insertThread(laptop, {
          id,
          projectId: P1,
          title: `Archived ${index}`,
          at: START,
          archivedAt: iso(START),
        });
        yield* insertMessage(laptop, {
          id: `${id}-1`,
          threadId: id,
          role: "user",
          text: "q",
          at: START + 6000,
        });
        yield* insertMessage(laptop, {
          id: `${id}-2`,
          threadId: id,
          role: "assistant",
          text: "archived body ".repeat(4000),
          at: START + 7000,
        });
      }
      yield* subscribe(256 * 1024);
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      const state = yield* subscription(mirror, laptop);
      expect(threadIds(yield* listLocal(mirror, laptop))).toContain("t-alpha");
      const archivedRead = yield* readLocal(mirror, laptop, { threadId: "t-archived-5" }).pipe(
        Effect.option,
      );
      const evicted =
        (state?.evictedThreadCount ?? 0) > 0 ||
        (archivedRead._tag === "Some" &&
          archivedRead.value.historyProvenance?.bodyEvicted === true);
      expect(evicted).toBe(true);

      // Corruption: a fresh service finds garbage and rebuilds from a full resync.
      const path = replicaPath(mirror.stateDir, laptop.id);
      const rebuilt = yield* Effect.scoped(
        Effect.gen(function* () {
          const fresh = yield* HistoryMirror.make.pipe(Effect.provideContext(mirror.context));
          NodeFS.writeFileSync(path, Buffer.alloc(16_384, 0x5a));
          for (const suffix of ["-wal", "-shm"]) NodeFS.rmSync(path + suffix, { force: true });
          yield* fresh.syncOnce(laptop.id);
          return threadIds(
            (yield* fresh.mirrorRead(laptop.id, {
              type: "list",
              input: { limit: 50 },
            })) as OrchestratorMcpThreadListResult,
          );
        }),
      );
      expect(rebuilt).toContain("t-alpha");
    }),
  );

  /** Records every sync request and answer, optionally changing the request or refusing it. */
  const tapSync = (
    network: Network,
    source: Node,
    change?: (body: Record<string, unknown>) => Record<string, unknown> | number,
  ) => {
    const answers: Array<{
      readonly request: Record<string, any>;
      readonly bytes: number;
      readonly body: HistoryMirrorSyncResponse;
    }> = [];
    const serve = network.handlers.get(source.origin)!;
    network.handlers.set(source.origin, async (request, clock) => {
      if (new URL(request.url).pathname !== HISTORY_MIRROR_SYNC_ROUTE) return serve(request, clock);
      const sent = (await request.clone().json()) as Record<string, unknown>;
      const changed = change === undefined ? sent : change(sent);
      if (typeof changed === "number")
        return Response.json({ code: "busy", message: "Synthetic refusal." }, { status: changed });
      const response = await serve(
        new Request(request.url, {
          method: "POST",
          headers: request.headers,
          body: JSON.stringify(changed),
        }),
        clock,
      );
      const text = await response.clone().text();
      if (response.ok)
        answers.push({
          request: changed,
          bytes: Buffer.byteLength(text),
          body: JSON.parse(text) as HistoryMirrorSyncResponse,
        });
      return response;
    });
    return answers;
  };

  const syncLog = (node: Node) =>
    NodeFS.readFileSync(
      NodePath.join(
        NodePath.dirname(Context.get(node.context, Config.ServerConfig).serverTracePath),
        "history-mirror-syncs.ndjson",
      ),
      "utf8",
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, any>);

  it.effect("sends one new message as one message, and reports what the sync did", () =>
    Effect.gen(function* () {
      const { network, laptop, mirror, mirrorSession, subscribe } = yield* world();
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true });
      yield* subscribe();
      const answers = tapSync(network, laptop);
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      const snapshotBytes = answers.reduce((sum, answer) => sum + answer.bytes, 0);
      expect((yield* subscription(mirror, laptop))?.lastSync).toMatchObject({
        mode: "snapshot",
        threads: { delta: 0, full: 3, refetched: 0 },
      });

      yield* TestClock.adjust("5 minutes");
      yield* insertMessage(laptop, {
        id: "m-alpha-4",
        threadId: "t-alpha",
        role: "assistant",
        text: "SHORT_NEW_REPLY",
        at: (yield* Clock.currentTimeMillis) - 1000,
      });
      answers.length = 0;
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      expect(answers).toHaveLength(1);
      expect(answers[0]!.body.threads).toEqual([]);
      expect(answers[0]!.body.threadDeltas!.map((delta) => delta.items.length)).toEqual([1]);
      expect(answers[0]!.bytes).toBeLessThan(snapshotBytes / 2);
      const alpha = yield* readLocal(mirror, laptop, { threadId: "t-alpha" });
      expect(alpha.items.map((entry) => entry.text)).toContain("SHORT_NEW_REPLY");
      expect(alpha.items).toHaveLength(3);

      const state = yield* subscription(mirror, laptop);
      expect(state?.lastSync).toMatchObject({
        outcome: "fresh",
        mode: "delta",
        responses: 1,
        responseBytes: answers[0]!.bytes,
        threads: { seen: 1, delta: 1, full: 0, unchanged: 0, refetched: 0 },
        refetchReasons: {},
        messagesReceived: 1,
        messagesWritten: 1,
        messagesDeleted: 0,
      });
      expect(state?.lastSync?.sourceExportMs).toBeGreaterThanOrEqual(0);
      expect(state?.slowestRecentSync).toBeDefined();

      // One line per sync beside the server's other logs, and one per answer at the source.
      const mirrorLines = syncLog(mirror);
      expect(mirrorLines.map((line) => [line.role, line.mode, line.outcome])).toEqual([
        ["mirror", "snapshot", "fresh"],
        ["mirror", "delta", "fresh"],
      ]);
      const sourceLines = syncLog(laptop);
      expect(sourceLines.at(-1)).toMatchObject({
        role: "source",
        mode: "delta",
        bytes: answers[0]!.bytes,
        threads: 0,
        threadDeltas: 1,
        messagesSent: 1,
        messagesInWindow: 3,
      });
      const logged = JSON.stringify([mirrorLines, sourceLines]);
      for (const secret of ["SHORT_NEW_REPLY", "Needle plan", "needle", "token-", "t-alpha"])
        expect(logged).not.toContain(secret);
    }),
  );

  it.effect("copies whole threads from a source that predates deltas", () =>
    Effect.gen(function* () {
      const { network, laptop, mirror, mirrorSession, subscribe } = yield* world();
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true });
      yield* subscribe();
      // Such a source ignores what it does not know, so it is as if the mirror never asked. The
      // same answer is what an older mirror, which does not ask, gets from this source.
      const answers = tapSync(
        network,
        laptop,
        ({ acceptsThreadDeltas: _, pageBytes: __, ...body }) => body,
      );
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      yield* TestClock.adjust("5 minutes");
      yield* insertMessage(laptop, {
        id: "m-alpha-4",
        threadId: "t-alpha",
        role: "assistant",
        text: "A new reply",
        at: (yield* Clock.currentTimeMillis) - 1000,
      });
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      const last = answers.at(-1)!.body;
      expect(last.threads.map((thread) => thread.items.length)).toEqual([3]);
      expect(last).not.toHaveProperty("threadDeltas");
      expect(last).not.toHaveProperty("sourceTimings");
      const alpha = yield* readLocal(mirror, laptop, { threadId: "t-alpha" });
      expect(alpha.items.map((entry) => entry.text)).toContain("A new reply");
      // The whole thread came, but only the message it gained was written.
      const report = (yield* subscription(mirror, laptop))?.lastSync;
      expect(report).toMatchObject({
        threads: { delta: 0, full: 1 },
        messagesReceived: 3,
        messagesWritten: 1,
      });
      expect(report).not.toHaveProperty("sourceExportMs");
    }),
  );

  it.effect("counts the wait for a late refusal and for a peer that never answers", () =>
    Effect.gen(function* () {
      const { network, laptop, mirror, mirrorSession, subscribe } = yield* world();
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true });
      yield* subscribe();
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      const gate = Promise.withResolvers<Response>();
      let asked = false;
      const answerWith = (answer: Promise<Response>) =>
        network.handlers.set(laptop.origin, () => {
          asked = true;
          return answer;
        });
      const lastSync = subscription(mirror, laptop).pipe(Effect.map((row) => row?.lastSync));

      answerWith(gate.promise);
      const refused = yield* Effect.forkChild(mirror.mirror.syncOnce(laptop.id));
      yield* eventually(() => asked, "first request");
      yield* TestClock.adjust("5 seconds");
      gate.resolve(Response.json({ code: "busy", message: "Synthetic refusal." }, { status: 503 }));
      expect(yield* Fiber.join(refused)).toBe("error");
      expect(yield* lastSync).toMatchObject({ waitMs: 5000, responses: 0, responseBytes: 0 });

      asked = false;
      answerWith(new Promise(() => {}));
      const timedOut = yield* Effect.forkChild(mirror.mirror.syncOnce(laptop.id));
      yield* eventually(() => asked, "second request");
      yield* TestClock.adjust("60 seconds");
      expect(yield* Fiber.join(timedOut)).toBe("offline_source");
      expect(yield* lastSync).toMatchObject({ waitMs: 60_000, responses: 0, responseBytes: 0 });
    }),
  );

  it.effect("stops the wait when the answer arrives, and counts a failed connection once", () =>
    Effect.gen(function* () {
      const waits: Array<number> = [];
      const sizes: Array<number> = [];
      /** Ends the request with `end` after two seconds. */
      const post = (end: (answer: PromiseWithResolvers<Response>) => void) => {
        const answer = Promise.withResolvers<Response>();
        const fetch: typeof globalThis.fetch = () => answer.promise;
        return Effect.gen(function* () {
          const http = yield* HttpClient.HttpClient;
          const posting = yield* Effect.forkChild(
            postPeer(
              http,
              { recordExpiry: () => Effect.void },
              {
                link: {} as never,
                generation: "generation",
                url: "https://laptop.invalid",
                token: "synthetic",
              },
              HISTORY_MIRROR_SYNC_ROUTE,
              {},
              Schema.String,
              {
                maxBytes: 1024,
                timeout: 60_000,
                decode: () => Effect.sleep("3 seconds").pipe(Effect.as(Option.some("decoded"))),
                onWait: (ms) => void waits.push(ms),
                onAnswer: (bytes) => void sizes.push(bytes),
              },
            ),
          );
          for (let step = 0; step < 6; step++) {
            if (step === 2) end(answer);
            for (let turn = 0; turn < 20; turn++) yield* settle;
            yield* TestClock.adjust("1 second");
          }
          return (yield* Fiber.join(posting))._tag;
        }).pipe(
          Effect.provide(
            FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))),
          ),
        );
      };
      expect(yield* post((answer) => answer.resolve(new Response("12345")))).toBe("ok");
      expect(waits).toEqual([2000]);
      expect(sizes).toEqual([5]);
      expect(yield* post((answer) => answer.reject(new TypeError("fetch failed")))).toBe(
        "unreachable",
      );
      expect(waits).toEqual([2000, 2000]);
      expect(sizes).toEqual([5]);
    }),
  );

  it.effect("saves no cursor until a thread its delta could not update was fetched whole", () =>
    Effect.gen(function* () {
      const { network, laptop, mirror, mirrorSession, subscribe } = yield* world();
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true });
      yield* subscribe();
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      const cursor = mirror
        .run(
          Effect.flatMap(SqlClient.SqlClient, (sql) =>
            makeHistoryMirrorControl(sql).getSubscription(laptop.id),
          ),
        )
        .pipe(Effect.map((row) => row?.cursor_json));
      const before = yield* cursor;

      yield* TestClock.adjust("5 minutes");
      // The text changes and the message keeps its timestamp.
      yield* sourceSql(
        laptop,
        (sql) => sql`UPDATE orchestration_v2_projection_messages
          SET payload_json = ${json({ text: "Rewritten question", attachments: [] })}
          WHERE message_id = 'm-beta-1'`,
      );
      yield* touchThread(laptop, "t-beta", (yield* Clock.currentTimeMillis) - 1000, "touch");
      let refuse = true;
      const answers = tapSync(network, laptop, (body) =>
        refuse && body.threadIds !== undefined ? 503 : body,
      );
      expect(yield* mirror.mirror.syncOnce(laptop.id)).not.toBe("fresh");
      expect(yield* cursor).toEqual(before);
      const texts = readLocal(mirror, laptop, { threadId: "t-beta" }).pipe(
        Effect.map((result) => result.items.map((entry) => entry.text)),
      );
      // Still the old copy, whole: nothing was written from the delta that did not match.
      expect(yield* texts).toEqual(["Beta question"]);

      refuse = false;
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      expect(yield* texts).toEqual(["Rewritten question"]);
      expect(yield* cursor).not.toEqual(before);
      expect(answers.at(-1)!.request.threadIds).toEqual(["t-beta"]);
      expect(answers.at(-1)!.body.threads).toHaveLength(1);
      expect((yield* subscription(mirror, laptop))?.lastSync).toMatchObject({
        threads: { delta: 1, full: 1, refetched: 1 },
        refetchReasons: { digest_mismatch: 1 },
      });
      // And once is enough.
      yield* TestClock.adjust("5 minutes");
      const asked = answers.length;
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      expect(answers).toHaveLength(asked + 1);
    }),
  );

  it.effect("answers reads while it deletes, never with a project excluded meanwhile", () =>
    Effect.gen(function* () {
      const { laptop, mirror, mirrorSession, subscribe } = yield* world();
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true });
      const BULK = 900;
      const text = "several words of synthetic text ".repeat(300);
      yield* sourceSql(laptop, (sql) =>
        Effect.gen(function* () {
          yield* sql`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${BULK - 1})
            INSERT INTO orchestration_v2_projection_threads
              (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
               created_at, updated_at, archived_at, deleted_at, payload_json)
            SELECT printf('t-bulk-%04d', i), ${P2}, printf('Bulk %d', i), 'codex', 'full-access',
              'default', ${iso(START)}, ${iso(START)}, NULL, NULL,
              ${json({ createdBy: "user", creationSource: "web", modelSelection: { model: "synthetic" } })}
            FROM n`;
          yield* sql`INSERT INTO orchestration_v2_projection_messages
            (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
            SELECT thread_id || '-m', thread_id, NULL, 'user', 0, ${iso(START)}, ${iso(START)},
              ${json({ text, attachments: [] })}
            FROM orchestration_v2_projection_threads WHERE thread_id LIKE 't-bulk-%'`;
        }),
      );
      yield* subscribe();
      expect(yield* mirror.mirror.syncOnce(laptop.id)).toBe("fresh");
      const db = new NodeSqlite.DatabaseSync(replicaPath(mirror.stateDir, laptop.id), {
        readOnly: true,
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));
      const count = db.prepare("SELECT COUNT(*) AS n FROM mirror_threads WHERE project_id = ?");
      const rows = () => (count.get(P2) as { readonly n: number }).n;
      expect(rows()).toBe(BULK + 1);

      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true, excludedProjectIds: [P2] });
      const syncing = yield* Effect.forkChild(mirror.mirror.syncOnce(laptop.id));
      let duringDeletion = 0;
      for (let left = rows(); left > 0; left = rows()) {
        const listed = (yield* mirror.mirror.mirrorRead(laptop.id, {
          type: "list",
          input: { limit: 50, projectId: P2 },
        })) as OrchestratorMcpThreadListResult;
        // Rows of the project are going and some are still there, so the exclusion is in force.
        if (left <= BULK) {
          duringDeletion++;
          expect(listed.threads).toEqual([]);
        }
        yield* settle;
      }
      expect(duringDeletion).toBeGreaterThan(1);
      expect(yield* Fiber.join(syncing)).toBe("fresh");
      expect(threadIds(yield* listLocal(mirror, laptop))).toEqual(["t-alpha", "t-beta"]);
    }).pipe(Effect.scoped),
  );

  it.effect("polls on cadence, backs off while offline and wakes on reconnect", () =>
    Effect.gen(function* () {
      const { network, laptop, mirror, mirrorSession, subscribe } = yield* world();
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true });
      yield* subscribe();
      const worker = yield* Effect.forkChild(mirror.mirror.run);
      // The source and the mirror pause between slices, so let each sync finish before the clock
      // moves: the worker sets its debounce and the next due time only then.
      let finished: string | undefined;
      const nextSyncFinished = Effect.gen(function* () {
        for (let turn = 0; turn < 2000; turn++) {
          const last = (yield* subscription(mirror, laptop))?.lastSync?.startedAt;
          if (last !== finished) {
            finished = last;
            for (let rest = 0; rest < 20; rest++) yield* settle;
            return;
          }
          yield* settle;
        }
        expect.fail("The sync did not finish.");
      });
      yield* nextSyncFinished;
      // The wake queued when the subscription was enabled runs once after its 2 s debounce.
      yield* TestClock.adjust("3 seconds");
      yield* nextSyncFinished;
      const afterFirst = syncHits(network);
      // 420 s ± 15%: nothing before 357 s, a sync by 483 s.
      yield* TestClock.adjust("350 seconds");
      for (let turn = 0; turn < 20; turn++) yield* settle;
      expect(syncHits(network)).toBe(afterFirst);
      // In steps, so no request is in flight for the 60 s after which the mirror gives up on it.
      for (let step = 0; step < 28 && syncHits(network) === afterFirst; step++) {
        yield* TestClock.adjust("5 seconds");
        for (let turn = 0; turn < 20; turn++) yield* settle;
      }
      expect(syncHits(network)).toBeGreaterThan(afterFirst);
      yield* nextSyncFinished;

      // Offline: attempts back off 15, 30, 60 s. Step the clock 5 s at a time and time them.
      network.offline.add(laptop.origin);
      const attempts = () => syncHits(network);
      const times: number[] = [];
      let seen = attempts();
      for (let step = 0; step < 150 && times.length < 4; step++) {
        yield* TestClock.adjust("5 seconds");
        for (let turn = 0; turn < 20; turn++) yield* settle;
        if (attempts() > seen) {
          expect(attempts()).toBe(seen + 1);
          seen = attempts();
          times.push(yield* Clock.currentTimeMillis);
        }
      }
      expect(times).toHaveLength(4);
      const gaps = times.slice(1).map((at, index) => (at - times[index]!) / 1000);
      expect(gaps).toEqual([15, 30, 60]);
      expect((yield* subscription(mirror, laptop))?.syncState).toBe("offline_source");
      const offlineAttempts = attempts();

      // Reconnect: a successful peer call wakes the worker well before the 60 s backoff.
      network.offline.delete(laptop.origin);
      const signals = Context.get(mirror.context, Signals.HistoryMirrorSignals);
      yield* signals.publish({ _tag: "reachable", environmentId: laptop.id });
      yield* settle;
      yield* TestClock.adjust("3 seconds");
      yield* eventually(() => attempts() === offlineAttempts + 1, "reconnect");
      yield* nextSyncFinished;
      expect((yield* subscription(mirror, laptop))?.syncState).toBe("fresh");
      yield* Fiber.interrupt(worker);
    }),
  );
});

describe("history mirror workers", () => {
  it.effect("sync again after a sync inherits an interrupt, and stop with their server", () =>
    Effect.gen(function* () {
      const { network, laptop, mirror, mirrorSession, subscribe } = yield* world();
      yield* setGrant(laptop, mirrorSession, { allowMirrorSync: true });
      yield* subscribe();
      network.interruptedLookups = 1;
      const worker = yield* Effect.forkChild(mirror.mirror.run);
      yield* eventually(() => network.interruptedLookups === 0, "interrupted lookup");
      yield* settle;
      expect(syncHits(network)).toBe(0);
      yield* TestClock.adjust("20 seconds");
      yield* eventually(() => syncHits(network) >= 1, "sync after the interrupt");

      yield* Fiber.interrupt(worker);
      const stopped = syncHits(network);
      yield* TestClock.adjust("1 hour");
      for (let turn = 0; turn < 20; turn++) yield* settle;
      expect(syncHits(network)).toBe(stopped);
    }),
  );
});

describe("history mirror source reader pool", () => {
  it.effect("steady-state sync and inventory run no writer SQL and probe tables once", () =>
    withPoolSource(({ sql, post }) =>
      Effect.gen(function* () {
        yield* poolInsertThread(sql, { id: "t-alpha", at: START + 1000 });
        yield* poolInsertMessages(sql, "t-alpha", 3);
        // First bind poolWrites once.
        const first = yield* poolTraced;
        const bound = yield* post(HISTORY_MIRROR_SYNC_ROUTE, poolSyncBody(), first.context);
        expect(bound.status).toBe(200);
        expect(
          poolWrites(first.queries).filter(({ query }) =>
            query.includes("UPDATE jones_peer_link_history_mirror_grants"),
          ),
        ).toHaveLength(1);

        const steady = yield* poolTraced;
        const synced = yield* post(HISTORY_MIRROR_SYNC_ROUTE, poolSyncBody(), steady.context);
        expect(synced.status).toBe(200);
        const body = synced.body as HistoryMirrorSyncResponse;
        expect(body.threads.map((thread) => thread.threadId)).toEqual(["t-alpha"]);
        const inventory = yield* post(
          HISTORY_MIRROR_INVENTORY_ROUTE,
          poolInventoryBody,
          steady.context,
        );
        expect(inventory.status).toBe(200);
        expect(
          (inventory.body as HistoryMirrorInventoryResponse).entries.map((entry) => entry.threadId),
        ).toEqual(["t-alpha"]);
        expect(poolWrites(steady.queries)).toEqual([]);
        const touched = (table: string) =>
          steady.queries.filter(({ query }) => query.includes(table));
        for (const table of [
          "orchestration_v2_projection_threads",
          "orchestration_v2_projection_messages",
          "jones_peer_link_history_mirror_grants",
        ]) {
          expect(touched(table).length, table).toBeGreaterThan(0);
          expect(new Set(touched(table).map(({ connection }) => connection))).toEqual(
            new Set(["reader"]),
          );
        }
        // Table presence is cached by the route layer, not re-probed per request.
        expect(touched("sqlite_master")).toEqual([]);

        // An already-recorded peer session only probes, on a reader.
        const recorded = traceSqlRouting();
        yield* makePeerLinkSourceReadGrants(sql).record(POOL_SESSION).pipe(recorded.trace);
        expect(recorded.queries.length).toBeGreaterThan(0);
        expect(poolWrites(recorded.queries)).toEqual([]);
      }),
    ),
  );

  it.effect(
    "binds a mirror once, refuses another mirror without writing, and keeps control poolWrites on the writer",
    () =>
      withPoolSource(({ sql, post }) =>
        Effect.gen(function* () {
          expect((yield* post(HISTORY_MIRROR_SYNC_ROUTE, poolSyncBody())).status).toBe(200);
          const wrong = yield* poolTraced;
          const refused = yield* post(
            HISTORY_MIRROR_SYNC_ROUTE,
            poolSyncBody({ mirrorEnvironmentId: POOL_OTHER_MIRROR }),
            wrong.context,
          );
          expect(refused.status).toBe(409);
          expect(refused.body.code).toBe("conflict");
          expect(poolWrites(wrong.queries)).toEqual([]);
          const inventory = yield* post(
            HISTORY_MIRROR_INVENTORY_ROUTE,
            { ...poolInventoryBody, mirrorEnvironmentId: POOL_OTHER_MIRROR },
            wrong.context,
          );
          expect(inventory.status).toBe(409);
          expect(poolWrites(wrong.queries)).toEqual([]);

          const control = makeHistoryMirrorControl(sql);
          const grant = yield* control.activeGrant(POOL_SESSION);
          expect(grant?.mirrorEnvironmentId).toBe(POOL_MIRROR);
          // A caller holding another revision cannot confirm a binding, even a matching one.
          expect(
            yield* control.bindMirror(POOL_SESSION, POOL_MIRROR, grant!.keyId!, {
              allowMirrorSync: true,
              revision: grant!.revision + 1,
              mirrorEnvironmentId: null,
              keyId: null,
            }),
          ).toBe(false);
          expect(yield* control.bindMirror(POOL_SESSION, POOL_MIRROR, grant!.keyId!)).toBe(true);
          expect(yield* control.bindMirror(POOL_SESSION, POOL_MIRROR, "another-key")).toBe(false);

          const transactional = traceSqlRouting();
          const subscription = yield* control
            .setSubscription({ sourceEnvironmentId: POOL_MIRROR, enabled: true })
            .pipe(transactional.trace);
          expect(subscription.enabled).toBe(1);
          const route = yield* control
            .setRoute(POOL_MIRROR, POOL_OTHER_MIRROR, true)
            .pipe(transactional.trace);
          expect(route?.mirror_environment_id).toBe(POOL_OTHER_MIRROR);
          expect(transactional.queries.length).toBeGreaterThan(0);
          expect(transactional.queries.every(({ connection }) => connection === "writer")).toBe(
            true,
          );
        }),
      ),
  );

  it.effect("answers busy, never unauthenticated, when authentication cannot read", () =>
    withPoolSource(({ post }) =>
      Effect.gen(function* () {
        poolAuthFailures.current = new Auth.ServerAuthSessionCredentialValidationError({
          cause: poolAdmissionFailure(),
        });
        const busy = yield* post(HISTORY_MIRROR_SYNC_ROUTE, poolSyncBody());
        expect(busy.status).toBe(503);
        expect(busy.body.code).toBe("mirror_unavailable");
        expect(busy.retryAfter).toBe("15");
        poolAuthFailures.current = new Auth.ServerAuthSessionCredentialValidationError({
          cause: new Error("synthetic internal failure"),
        });
        const failed = yield* post(HISTORY_MIRROR_INVENTORY_ROUTE, poolInventoryBody);
        expect(failed.status).toBe(500);
        expect(failed.body.code).toBe("mirror_unavailable");
        poolAuthFailures.current = undefined;
        expect((yield* post(HISTORY_MIRROR_SYNC_ROUTE, poolSyncBody())).status).toBe(200);
      }),
    ),
  );

  it.effect("refuses a busy first thread with 503 and returns a partial page after progress", () =>
    withPoolSource(({ sql, hooks, post }) =>
      Effect.gen(function* () {
        for (const [index, id] of ["t-1", "t-2", "t-3"].entries())
          yield* poolInsertThread(sql, { id, at: START + (index + 1) * 1000 });
        const failOn =
          (threadId: string): PoolHook =>
          (text, values) =>
            text.includes("COUNT(*) AS total") && values.includes(threadId)
              ? Effect.fail(poolAdmissionFailure())
              : null;
        hooks.current = failOn("t-1");
        const busy = yield* post(HISTORY_MIRROR_SYNC_ROUTE, poolSyncBody());
        expect(busy.status).toBe(503);
        expect(busy.retryAfter).toBe("15");
        hooks.current = failOn("t-2");
        const partial = yield* post(HISTORY_MIRROR_SYNC_ROUTE, poolSyncBody());
        expect(partial.status).toBe(200);
        const page = partial.body as HistoryMirrorSyncResponse;
        expect(page.threads.map((thread) => thread.threadId)).toEqual(["t-1"]);
        expect(page.hasMore).toBe(true);
        hooks.current = undefined;
        const rest = yield* post(
          HISTORY_MIRROR_SYNC_ROUTE,
          poolSyncBody({ cursor: page.nextCursor }),
        );
        expect(
          (rest.body as HistoryMirrorSyncResponse).threads.map((thread) => thread.threadId),
        ).toEqual(["t-2", "t-3"]);
      }),
    ),
  );

  it.effect("admits one export at a time and serves interactive reads beside it", () =>
    withPoolSource(({ sql, hooks, post }) =>
      Effect.gen(function* () {
        yield* poolInsertThread(sql, { id: "t-held", at: START + 1000 });
        // Paused between reads, with no reader leased: a second export is refused at once.
        const between = yield* poolPauseAt(hooks, (text) =>
          text.includes("g.allow_offline_mirror_read = 1"),
        );
        const first = yield* Effect.forkChild(post(HISTORY_MIRROR_SYNC_ROUTE, poolSyncBody()), {
          startImmediately: true,
        });
        yield* between.entered;
        const second = yield* post(HISTORY_MIRROR_INVENTORY_ROUTE, poolInventoryBody);
        expect(second.status).toBe(503);
        expect(second.retryAfter).toBe("15");
        expect(second.body.message).toContain("already in progress");
        yield* between.release;
        expect((yield* Fiber.join(first)).status).toBe(200);

        // Paused inside a thread's read transaction: the shared reader is leased, slot 0 is not.
        const inside = yield* poolPauseAt(
          hooks,
          (text, values) => text.includes("COUNT(*) AS total") && values.includes("t-held"),
        );
        const sync = yield* Effect.forkChild(post(HISTORY_MIRROR_SYNC_ROUTE, poolSyncBody()), {
          startImmediately: true,
        });
        yield* inside.entered;
        const interactive = traceSqlRouting();
        const rows = yield* sql<{ value: number }>`SELECT 1 AS value`.pipe(
          NodeSqliteClient.readOnly,
          interactive.trace,
        );
        expect(rows).toEqual([{ value: 1 }]);
        expect(interactive.queries.map(({ connection }) => connection)).toEqual(["reader"]);
        // A background read waits for the leased shared slot instead.
        const background = yield* Effect.forkChild(
          sql`SELECT 1 AS value`.pipe(NodeSqliteClient.readOnly, backgroundRead),
          { startImmediately: true },
        );
        expect(background.pollUnsafe()).toBeUndefined();
        yield* inside.release;
        expect((yield* Fiber.join(sync)).status).toBe(200);
        expect(yield* Fiber.join(background)).toEqual([{ value: 1 }]);
        hooks.current = undefined;
        expect((yield* post(HISTORY_MIRROR_INVENTORY_ROUTE, poolInventoryBody)).status).toBe(200);
      }),
    ),
  );

  it.effect("refuses a page or inventory whose grant changed while it was read", () =>
    withPoolSource(({ sql, hooks, post }) =>
      Effect.gen(function* () {
        yield* poolInsertThread(sql, { id: "t-alpha", at: START + 1000 });
        expect((yield* post(HISTORY_MIRROR_SYNC_ROUTE, poolSyncBody())).status).toBe(200);
        const changeDuring = Effect.fn("test.changeDuring")(function* (
          route: string,
          body: unknown,
          marker: string,
        ) {
          const pause = yield* poolPauseAt(hooks, (text) => text.includes(marker));
          const request = yield* Effect.forkChild(post(route, body), { startImmediately: true });
          yield* pause.entered;
          yield* poolSetGrant(sql, { allowMirrorSync: true });
          yield* pause.release;
          return yield* Fiber.join(request);
        });
        const inventory = yield* changeDuring(
          HISTORY_MIRROR_INVENTORY_ROUTE,
          poolInventoryBody,
          "SELECT t.thread_id, t.updated_at",
        );
        expect(inventory.status).toBe(409);
        expect(inventory.body.code).toBe("conflict");
        const sync = yield* changeDuring(
          HISTORY_MIRROR_SYNC_ROUTE,
          poolSyncBody(),
          "COUNT(*) AS total",
        );
        expect(sync.status).toBe(409);
        expect(sync.body.code).toBe("conflict");
        hooks.current = undefined;
        expect((yield* post(HISTORY_MIRROR_SYNC_ROUTE, poolSyncBody())).status).toBe(200);
      }),
    ),
  );

  it.effect("an excluded-everything grant answers without reading history", () =>
    withPoolSource(({ sql, post }) =>
      Effect.gen(function* () {
        yield* poolInsertThread(sql, { id: "t-alpha", at: START + 1000 });
        yield* poolSetGrant(sql, {
          allowMirrorSync: true,
          excludedProjectIds: [ProjectId.make("*")],
        });
        const request = yield* poolTraced;
        const synced = yield* post(HISTORY_MIRROR_SYNC_ROUTE, poolSyncBody(), request.context);
        expect(synced.status).toBe(200);
        expect((synced.body as HistoryMirrorSyncResponse).threads).toEqual([]);
        const inventory = yield* post(
          HISTORY_MIRROR_INVENTORY_ROUTE,
          poolInventoryBody,
          request.context,
        );
        expect(inventory.status).toBe(200);
        expect((inventory.body as HistoryMirrorInventoryResponse).entries).toEqual([]);
        expect(
          request.queries.filter(({ query }) =>
            query.includes("FROM orchestration_v2_projection_threads t"),
          ),
        ).toEqual([]);
      }),
    ),
  );

  it.effect(
    "scans a long thread by keyset in one read snapshot and bounds it by rows and time",
    () =>
      withPoolSource(({ sql, hooks, post }) =>
        Effect.gen(function* () {
          yield* poolInsertThread(sql, { id: "t-long", at: START + 1000 });
          yield* poolInsertMessages(sql, "t-long", 450);
          // Bind first: only the steady state is poolTraced.
          expect(
            (yield* post(HISTORY_MIRROR_SYNC_ROUTE, poolSyncBody({ threadIds: ["t-long"] })))
              .status,
          ).toBe(200);
          const request = yield* poolTraced;
          const synced = yield* post(
            HISTORY_MIRROR_SYNC_ROUTE,
            poolSyncBody({ threadIds: ["t-long"] }),
            request.context,
          );
          const [thread] = (synced.body as HistoryMirrorSyncResponse).threads;
          expect(thread!.itemCount).toBe(450);
          expect(thread!.truncatedOlder).toBe(false);
          expect(thread!.items.map((item) => item.position)).toEqual(
            Array.from({ length: 450 }, (_, index) => index),
          );
          const scans = request.queries.filter(({ query }) =>
            query.includes("FROM orchestration_v2_projection_messages m"),
          );
          expect(scans.some(({ query }) => query.includes("(m.created_at, m.message_id) <"))).toBe(
            true,
          );
          expect(scans.some(({ query }) => /OFFSET/i.test(query))).toBe(false);
          expect(new Set(request.queries.map(({ connection }) => connection))).toEqual(
            new Set(["reader"]),
          );

          // Row cap: the first user prompt plus the newest that fit.
          yield* poolInsertThread(sql, { id: "t-rows", at: START + 2000 });
          yield* poolInsertMessages(sql, "t-rows", 2_100);
          const rows = yield* post(
            HISTORY_MIRROR_SYNC_ROUTE,
            poolSyncBody({ threadIds: ["t-rows"] }),
          );
          const [capped] = (rows.body as HistoryMirrorSyncResponse).threads;
          expect(capped!.items).toHaveLength(2_000);
          expect(capped!.truncatedOlder).toBe(true);
          expect(capped!.items.map((item) => item.position)).toEqual([
            0,
            ...Array.from({ length: 1_999 }, (_, index) => 101 + index),
          ]);

          // Serialized cap: many small texts with large attachment metadata stop before the text cap.
          yield* poolInsertThread(sql, { id: "t-meta", at: START + 3000 });
          yield* sql.withTransaction(
            Effect.forEach(
              Array.from({ length: 400 }, (_, index) => index),
              (index) =>
                sql`INSERT INTO orchestration_v2_projection_messages
                (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
                VALUES (${`t-meta-m${String(index).padStart(5, "0")}`}, 't-meta', 'run-1',
                  ${index % 2 === 0 ? "user" : "assistant"}, 0, ${iso(START + index * 1000)},
                  ${iso(START + index * 1000)}, ${json({
                    text: "x",
                    attachments: Array.from({ length: 32 }, (_, slot) => ({
                      id: `a-${index}-${slot}`,
                      type: "file",
                      name: "n".repeat(240),
                      mimeType: "text/plain",
                      sizeBytes: 1,
                    })),
                  })})`,
              { discard: true },
            ),
          );
          const meta = yield* post(
            HISTORY_MIRROR_SYNC_ROUTE,
            poolSyncBody({ threadIds: ["t-meta"] }),
          );
          const [heavy] = (meta.body as HistoryMirrorSyncResponse).threads;
          expect(heavy!.truncatedOlder).toBe(true);
          expect(heavy!.items.length).toBeLessThan(400);
          expect(
            heavy!.items.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item)), 0),
          ).toBeLessThanOrEqual(2 * 1024 * 1024);

          // Time bound: past the per-thread budget the scan stops between keyset steps.
          let stepped = false;
          hooks.current = (text, values) =>
            !stepped && text.includes("ORDER BY m.created_at DESC") && values.includes("t-long")
              ? Effect.suspend(() => {
                  stepped = true;
                  return TestClock.adjust("6 seconds");
                })
              : null;
          const slow = yield* post(
            HISTORY_MIRROR_SYNC_ROUTE,
            poolSyncBody({ threadIds: ["t-long"] }),
          );
          const [timed] = (slow.body as HistoryMirrorSyncResponse).threads;
          expect(timed!.truncatedOlder).toBe(true);
          // The first prompt plus the newest keyset step.
          expect(timed!.items).toHaveLength(201);
          expect(timed!.items.at(-1)!.position).toBe(449);
        }),
      ),
  );
});
