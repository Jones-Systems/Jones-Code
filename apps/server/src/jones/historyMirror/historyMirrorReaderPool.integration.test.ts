/* oxlint-disable t3code/no-mock-soup-in-tests -- The source routes need auth, settings and identity
   boundaries only; persistence is the real file-backed reader pool under test. */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  AuthSessionId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
} from "@t3tools/contracts";
import {
  HISTORY_MIRROR_INVENTORY_ROUTE,
  HISTORY_MIRROR_SYNC_ROUTE,
  type HistoryMirrorInventoryResponse,
  type HistoryMirrorSyncResponse,
} from "@t3tools/contracts/jones/historyMirror";
import { SqliteReaderAdmissionError } from "@t3tools/shared/jones/sqliteReaders/admissionFailure";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { SqlError, classifySqliteError } from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";
import { HttpRouter, HttpServer } from "effect/http";
import { expect } from "vite-plus/test";

import * as Auth from "../../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as Environment from "../../environment/ServerEnvironment.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { traceSqlRouting } from "../../persistence/testkit/SqliteRouting.ts";
import * as Settings from "../../serverSettings.ts";
import { makePeerLinkSourceReadGrants } from "../persistence/PeerLinkSourceReadGrants.ts";
import { backgroundRead } from "../serverParallelism/readClassification.ts";
import { readerPoolOptions } from "../serverParallelism/persistenceOptions.ts";
import { makeHistoryMirrorControl } from "./controlStore.ts";
import * as HistoryMirror from "./HistoryMirror.ts";
import { routeLayer } from "./http.ts";

const START = Date.parse("2026-03-01T00:00:00.000Z");
const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));
const P1 = ProjectId.make("project-alpha");
const P2 = ProjectId.make("project-private");
const MIRROR = EnvironmentId.make("synthetic-mirror");
const OTHER_MIRROR = EnvironmentId.make("synthetic-other-mirror");
const SESSION = AuthSessionId.make("synthetic-mirror-session");
const TOKEN = "synthetic-mirror-token";
const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const admissionFailure = () =>
  new SqlError({
    reason: classifySqliteError(new SqliteReaderAdmissionError({ reason: "queue-timeout" }), {
      message: "SQLite reader admission failed",
      operation: "acquire",
    }),
  });

/**
 * Lets a test act on one source statement: fail it as a busy reader would, or run work first.
 * Everything else reaches the real pooled client unchanged.
 */
type Hook = (text: string, values: ReadonlyArray<unknown>) => Effect.Effect<void, SqlError> | null;

const hookedSql = (sql: SqlClient.SqlClient, hooks: { current: Hook | undefined }) =>
  new Proxy(sql, {
    apply(target, thisArg, args: Array<unknown>) {
      const statement = Reflect.apply(target, thisArg, args) as Effect.Effect<unknown, SqlError>;
      const strings = args[0];
      const hook = hooks.current;
      if (hook === undefined || !Array.isArray(strings)) return statement;
      const before = hook((strings as ReadonlyArray<string>).join("?"), args.slice(1));
      return before === null ? statement : Effect.andThen(before, statement);
    },
  });

/** Pauses the first statement matching `match` until released; `entered` marks the pause. */
const pauseAt = Effect.fn("test.pauseAt")(function* (
  hooks: { current: Hook | undefined },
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

const authFailures = { current: undefined as Auth.ServerAuthInternalError | undefined };

const sourceLayer = (dbPath: string, backgroundQueueTimeoutMs: number) =>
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
        if (authFailures.current !== undefined) return Effect.fail(authFailures.current);
        return (request.headers.authorization ?? "") === `Bearer ${TOKEN}`
          ? Effect.succeed({
              sessionId: SESSION,
              label: "Synthetic",
              access: "read-only",
              peerLink: true,
            })
          : Effect.fail(new Auth.ServerAuthMissingCredentialError({}));
      },
    }),
    Layer.mock(HistoryMirror.HistoryMirror)({}),
    Sqlite.layerFromPath(dbPath, { ...readerPoolOptions(2), backgroundQueueTimeoutMs }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

interface Source {
  readonly sql: SqlClient.SqlClient;
  readonly hooks: { current: Hook | undefined };
  readonly post: (
    route: string,
    body: unknown,
    context?: Context.Context<never>,
  ) => Effect.Effect<{ status: number; body: any; retryAfter: string | null }>;
}

const withSource = <A, E>(
  use: (source: Source) => Effect.Effect<A, E>,
  backgroundQueueTimeoutMs = 30_000,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "jones-mirror-pool-" });
    const context = yield* Layer.build(
      sourceLayer(path.join(directory, "state.sqlite"), backgroundQueueTimeoutMs),
    );
    const sql = Context.get(context, SqlClient.SqlClient);
    const hooks: Source["hooks"] = { current: undefined };
    const web = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          routeLayer.pipe(
            Layer.provide(
              Layer.succeedContext(
                Context.add(context, SqlClient.SqlClient, hookedSql(sql, hooks)),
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
    const post: Source["post"] = (route, body, requestContext = outer) =>
      Effect.promise(async () => {
        const response = await web.handler(
          new Request(`https://source.invalid${route}`, {
            method: "POST",
            headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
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
    yield* seed(sql);
    authFailures.current = undefined;
    return yield* use({ sql, hooks, post });
  }).pipe(
    Effect.ensuring(Effect.sync(() => (authFailures.current = undefined))),
    Effect.scoped,
    Effect.provide(NodeServices.layer),
  );

const seed = Effect.fn("test.seed")(function* (sql: SqlClient.SqlClient) {
  yield* sql`INSERT INTO auth_sessions
    (session_id, subject, scopes, method, client_label, client_device_type, issued_at, expires_at)
    VALUES (${SESSION}, 'mcp-client', '[]', 'bearer-access-token', 'Synthetic', 'bot',
      ${iso(START)}, '2099-01-01T00:00:00.000Z')`;
  yield* makePeerLinkSourceReadGrants(sql).record(SESSION);
  for (const [projectId, title] of [
    [P1, "Alpha"],
    [P2, "Private"],
  ] as const)
    yield* sql`INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${projectId}, ${title}, ${"/synthetic/" + projectId}, '[]', ${iso(START)}, ${iso(START)})`;
  yield* setGrant(sql, { allowMirrorSync: true });
});

const setGrant = (
  sql: SqlClient.SqlClient,
  grant: { readonly allowMirrorSync: boolean; readonly excludedProjectIds?: Array<ProjectId> },
) =>
  Effect.gen(function* () {
    const control = makeHistoryMirrorControl(sql);
    const current = yield* control.activeGrant(SESSION);
    const result = yield* control.setGrant({
      sessionId: SESSION,
      expectedRevision: current?.revision ?? 0,
      allowMirrorSync: grant.allowMirrorSync,
      allowOfflineMirrorRead: false,
      excludedProjectIds: grant.excludedProjectIds ?? [],
      offlineRetentionDays: 7,
    });
    expect(result).not.toBe("conflict");
  });

const insertThread = (
  sql: SqlClient.SqlClient,
  input: { readonly id: string; readonly projectId?: ProjectId; readonly at: number },
) =>
  sql`INSERT INTO orchestration_v2_projection_threads
    (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
     created_at, updated_at, archived_at, deleted_at, payload_json)
    VALUES (${input.id}, ${input.projectId ?? P1}, ${"Thread " + input.id}, 'codex', 'full-access',
      'default', ${iso(START)}, ${iso(input.at)}, NULL, NULL,
      ${json({ createdBy: "user", creationSource: "web", modelSelection: { model: "synthetic" } })})`;

const insertMessages = (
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

const syncBody = (overrides: Record<string, unknown> = {}) => ({
  mirrorEnvironmentId: MIRROR,
  mode: "snapshot",
  cursor: null,
  since: null,
  ...overrides,
});
const inventoryBody = { mirrorEnvironmentId: MIRROR, after: null };

/** A traced request context: the handler's statements record which connection served them. */
const traced = Effect.gen(function* () {
  const { queries, trace } = traceSqlRouting();
  const context = yield* trace(Effect.context<never>());
  return { queries, context };
});
const writes = (queries: ReadonlyArray<{ query: string; connection: unknown }>) =>
  queries.filter((entry) => entry.connection !== "reader");

it.effect("steady-state sync and inventory run no writer SQL and probe tables once", () =>
  withSource(({ sql, post }) =>
    Effect.gen(function* () {
      yield* insertThread(sql, { id: "t-alpha", at: START + 1000 });
      yield* insertMessages(sql, "t-alpha", 3);
      // First bind writes once.
      const first = yield* traced;
      const bound = yield* post(HISTORY_MIRROR_SYNC_ROUTE, syncBody(), first.context);
      expect(bound.status).toBe(200);
      expect(
        writes(first.queries).filter(({ query }) =>
          query.includes("UPDATE jones_peer_link_history_mirror_grants"),
        ),
      ).toHaveLength(1);

      const steady = yield* traced;
      const synced = yield* post(HISTORY_MIRROR_SYNC_ROUTE, syncBody(), steady.context);
      expect(synced.status).toBe(200);
      const body = synced.body as HistoryMirrorSyncResponse;
      expect(body.threads.map((thread) => thread.threadId)).toEqual(["t-alpha"]);
      const inventory = yield* post(HISTORY_MIRROR_INVENTORY_ROUTE, inventoryBody, steady.context);
      expect(inventory.status).toBe(200);
      expect(
        (inventory.body as HistoryMirrorInventoryResponse).entries.map((entry) => entry.threadId),
      ).toEqual(["t-alpha"]);
      expect(writes(steady.queries)).toEqual([]);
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
      yield* makePeerLinkSourceReadGrants(sql).record(SESSION).pipe(recorded.trace);
      expect(recorded.queries.length).toBeGreaterThan(0);
      expect(writes(recorded.queries)).toEqual([]);
    }),
  ),
);

it.effect(
  "binds a mirror once, refuses another mirror without writing, and keeps control writes on the writer",
  () =>
    withSource(({ sql, post }) =>
      Effect.gen(function* () {
        expect((yield* post(HISTORY_MIRROR_SYNC_ROUTE, syncBody())).status).toBe(200);
        const wrong = yield* traced;
        const refused = yield* post(
          HISTORY_MIRROR_SYNC_ROUTE,
          syncBody({ mirrorEnvironmentId: OTHER_MIRROR }),
          wrong.context,
        );
        expect(refused.status).toBe(409);
        expect(refused.body.code).toBe("conflict");
        expect(writes(wrong.queries)).toEqual([]);
        const inventory = yield* post(
          HISTORY_MIRROR_INVENTORY_ROUTE,
          { ...inventoryBody, mirrorEnvironmentId: OTHER_MIRROR },
          wrong.context,
        );
        expect(inventory.status).toBe(409);
        expect(writes(wrong.queries)).toEqual([]);

        const control = makeHistoryMirrorControl(sql);
        const grant = yield* control.activeGrant(SESSION);
        expect(grant?.mirrorEnvironmentId).toBe(MIRROR);
        // A caller holding another revision cannot confirm a binding, even a matching one.
        expect(
          yield* control.bindMirror(SESSION, MIRROR, grant!.keyId!, {
            allowMirrorSync: true,
            revision: grant!.revision + 1,
            mirrorEnvironmentId: null,
            keyId: null,
          }),
        ).toBe(false);
        expect(yield* control.bindMirror(SESSION, MIRROR, grant!.keyId!)).toBe(true);
        expect(yield* control.bindMirror(SESSION, MIRROR, "another-key")).toBe(false);

        const transactional = traceSqlRouting();
        const subscription = yield* control
          .setSubscription({ sourceEnvironmentId: MIRROR, enabled: true })
          .pipe(transactional.trace);
        expect(subscription.enabled).toBe(1);
        const route = yield* control.setRoute(MIRROR, OTHER_MIRROR, true).pipe(transactional.trace);
        expect(route?.mirror_environment_id).toBe(OTHER_MIRROR);
        expect(transactional.queries.length).toBeGreaterThan(0);
        expect(transactional.queries.every(({ connection }) => connection === "writer")).toBe(true);
      }),
    ),
);

it.effect("answers busy, never unauthenticated, when authentication cannot read", () =>
  withSource(({ post }) =>
    Effect.gen(function* () {
      authFailures.current = new Auth.ServerAuthSessionCredentialValidationError({
        cause: admissionFailure(),
      });
      const busy = yield* post(HISTORY_MIRROR_SYNC_ROUTE, syncBody());
      expect(busy.status).toBe(503);
      expect(busy.body.code).toBe("mirror_unavailable");
      expect(busy.retryAfter).toBe("15");
      authFailures.current = new Auth.ServerAuthSessionCredentialValidationError({
        cause: new Error("synthetic internal failure"),
      });
      const failed = yield* post(HISTORY_MIRROR_INVENTORY_ROUTE, inventoryBody);
      expect(failed.status).toBe(500);
      expect(failed.body.code).toBe("mirror_unavailable");
      authFailures.current = undefined;
      expect((yield* post(HISTORY_MIRROR_SYNC_ROUTE, syncBody())).status).toBe(200);
    }),
  ),
);

it.effect("refuses a busy first thread with 503 and returns a partial page after progress", () =>
  withSource(({ sql, hooks, post }) =>
    Effect.gen(function* () {
      for (const [index, id] of ["t-1", "t-2", "t-3"].entries())
        yield* insertThread(sql, { id, at: START + (index + 1) * 1000 });
      const failOn =
        (threadId: string): Hook =>
        (text, values) =>
          text.includes("COUNT(*) AS total") && values.includes(threadId)
            ? Effect.fail(admissionFailure())
            : null;
      hooks.current = failOn("t-1");
      const busy = yield* post(HISTORY_MIRROR_SYNC_ROUTE, syncBody());
      expect(busy.status).toBe(503);
      expect(busy.retryAfter).toBe("15");
      hooks.current = failOn("t-2");
      const partial = yield* post(HISTORY_MIRROR_SYNC_ROUTE, syncBody());
      expect(partial.status).toBe(200);
      const page = partial.body as HistoryMirrorSyncResponse;
      expect(page.threads.map((thread) => thread.threadId)).toEqual(["t-1"]);
      expect(page.hasMore).toBe(true);
      hooks.current = undefined;
      const rest = yield* post(HISTORY_MIRROR_SYNC_ROUTE, syncBody({ cursor: page.nextCursor }));
      expect(
        (rest.body as HistoryMirrorSyncResponse).threads.map((thread) => thread.threadId),
      ).toEqual(["t-2", "t-3"]);
    }),
  ),
);

it.effect("admits one export at a time and serves interactive reads beside it", () =>
  withSource(({ sql, hooks, post }) =>
    Effect.gen(function* () {
      yield* insertThread(sql, { id: "t-held", at: START + 1000 });
      // Paused between reads, with no reader leased: a second export is refused at once.
      const between = yield* pauseAt(hooks, (text) =>
        text.includes("g.allow_offline_mirror_read = 1"),
      );
      const first = yield* Effect.forkChild(post(HISTORY_MIRROR_SYNC_ROUTE, syncBody()), {
        startImmediately: true,
      });
      yield* between.entered;
      const second = yield* post(HISTORY_MIRROR_INVENTORY_ROUTE, inventoryBody);
      expect(second.status).toBe(503);
      expect(second.retryAfter).toBe("15");
      expect(second.body.message).toContain("already in progress");
      yield* between.release;
      expect((yield* Fiber.join(first)).status).toBe(200);

      // Paused inside a thread's read transaction: the shared reader is leased, slot 0 is not.
      const inside = yield* pauseAt(
        hooks,
        (text, values) => text.includes("COUNT(*) AS total") && values.includes("t-held"),
      );
      const sync = yield* Effect.forkChild(post(HISTORY_MIRROR_SYNC_ROUTE, syncBody()), {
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
      expect((yield* post(HISTORY_MIRROR_INVENTORY_ROUTE, inventoryBody)).status).toBe(200);
    }),
  ),
);

it.effect("refuses a page or inventory whose grant changed while it was read", () =>
  withSource(({ sql, hooks, post }) =>
    Effect.gen(function* () {
      yield* insertThread(sql, { id: "t-alpha", at: START + 1000 });
      expect((yield* post(HISTORY_MIRROR_SYNC_ROUTE, syncBody())).status).toBe(200);
      const changeDuring = Effect.fn("test.changeDuring")(function* (
        route: string,
        body: unknown,
        marker: string,
      ) {
        const pause = yield* pauseAt(hooks, (text) => text.includes(marker));
        const request = yield* Effect.forkChild(post(route, body), { startImmediately: true });
        yield* pause.entered;
        yield* setGrant(sql, { allowMirrorSync: true });
        yield* pause.release;
        return yield* Fiber.join(request);
      });
      const inventory = yield* changeDuring(
        HISTORY_MIRROR_INVENTORY_ROUTE,
        inventoryBody,
        "SELECT t.thread_id, t.updated_at",
      );
      expect(inventory.status).toBe(409);
      expect(inventory.body.code).toBe("conflict");
      const sync = yield* changeDuring(HISTORY_MIRROR_SYNC_ROUTE, syncBody(), "COUNT(*) AS total");
      expect(sync.status).toBe(409);
      expect(sync.body.code).toBe("conflict");
      hooks.current = undefined;
      expect((yield* post(HISTORY_MIRROR_SYNC_ROUTE, syncBody())).status).toBe(200);
    }),
  ),
);

it.effect("an excluded-everything grant answers without reading history", () =>
  withSource(({ sql, post }) =>
    Effect.gen(function* () {
      yield* insertThread(sql, { id: "t-alpha", at: START + 1000 });
      yield* setGrant(sql, { allowMirrorSync: true, excludedProjectIds: [ProjectId.make("*")] });
      const request = yield* traced;
      const synced = yield* post(HISTORY_MIRROR_SYNC_ROUTE, syncBody(), request.context);
      expect(synced.status).toBe(200);
      expect((synced.body as HistoryMirrorSyncResponse).threads).toEqual([]);
      const inventory = yield* post(HISTORY_MIRROR_INVENTORY_ROUTE, inventoryBody, request.context);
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

it.effect("scans a long thread by keyset in one read snapshot and bounds it by rows and time", () =>
  withSource(({ sql, hooks, post }) =>
    Effect.gen(function* () {
      yield* insertThread(sql, { id: "t-long", at: START + 1000 });
      yield* insertMessages(sql, "t-long", 450);
      // Bind first: only the steady state is traced.
      expect(
        (yield* post(HISTORY_MIRROR_SYNC_ROUTE, syncBody({ threadIds: ["t-long"] }))).status,
      ).toBe(200);
      const request = yield* traced;
      const synced = yield* post(
        HISTORY_MIRROR_SYNC_ROUTE,
        syncBody({ threadIds: ["t-long"] }),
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
      yield* insertThread(sql, { id: "t-rows", at: START + 2000 });
      yield* insertMessages(sql, "t-rows", 2_100);
      const rows = yield* post(HISTORY_MIRROR_SYNC_ROUTE, syncBody({ threadIds: ["t-rows"] }));
      const [capped] = (rows.body as HistoryMirrorSyncResponse).threads;
      expect(capped!.items).toHaveLength(2_000);
      expect(capped!.truncatedOlder).toBe(true);
      expect(capped!.items.map((item) => item.position)).toEqual([
        0,
        ...Array.from({ length: 1_999 }, (_, index) => 101 + index),
      ]);

      // Serialized cap: many small texts with large attachment metadata stop before the text cap.
      yield* insertThread(sql, { id: "t-meta", at: START + 3000 });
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
      const meta = yield* post(HISTORY_MIRROR_SYNC_ROUTE, syncBody({ threadIds: ["t-meta"] }));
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
      const slow = yield* post(HISTORY_MIRROR_SYNC_ROUTE, syncBody({ threadIds: ["t-long"] }));
      const [timed] = (slow.body as HistoryMirrorSyncResponse).threads;
      expect(timed!.truncatedOlder).toBe(true);
      // The first prompt plus the newest keyset step.
      expect(timed!.items).toHaveLength(201);
      expect(timed!.items.at(-1)!.position).toBe(449);
    }),
  ),
);
