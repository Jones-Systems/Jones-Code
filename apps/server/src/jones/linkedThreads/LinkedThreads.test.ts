/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { LinkedThreadHandoff } from "@t3tools/contracts/jones/linkedThreads";
import type {
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Toolkit from "effect/ai/Toolkit";
import * as Schema from "effect/Schema";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { RecordedAppThreadJson } from "../../orchestration-v2/RecordedTypes.ts";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Environment from "../../environment/ServerEnvironment.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import migration from "../persistence/Migrations/122_JonesThreadLinks.ts";
import mirrorRevision from "../persistence/Migrations/179_JonesThreadLinkMirrorRevision.ts";
import handoffOffers from "../persistence/Migrations/206_JonesThreadHandoffOffers.ts";
import * as LinkedThreads from "./LinkedThreads.ts";
import {
  idleThreadProjection,
  liveThreadShell,
  liveThreadsLayer,
} from "../../mcp/McpToolAccess.testkit.ts";
import { HandlersLayer, toLayer } from "../../mcp/McpToolAccess.ts";
import * as Orchestrator from "../../mcp/OrchestratorMcpService.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as DateTime from "effect/DateTime";
import { linkedThreadIdentity } from "./identity.ts";
import { actorFromCaller } from "./authorization.ts";
import * as Invocation from "../../mcp/McpInvocationContext.ts";
import { ThreadLinksTool, threadLinksHandler, ThreadLinkTool, threadLinkHandler } from "./tools.ts";
import type { Caller } from "../../mcp/threadAccess.ts";
import {
  encodeLinkedMessageOrigin,
  withLinkedMessageOrigin,
} from "../peerTransport/LinkedMessageOrigin.ts";

const here = EnvironmentId.make("env:local");
const away = EnvironmentId.make("env:remote");
const endpoint = (id: string, environmentId = here) => ({
  environmentId,
  threadId: ThreadId.make(id),
});
const a = endpoint("a"),
  b = endpoint("b"),
  c = endpoint("c");
const user = { type: "user" } as const;
const encodeThread = Schema.encodeSync(Schema.fromJsonString(RecordedAppThreadJson));
const insertThread = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const payload = encodeThread(idleThreadProjection(liveThreadShell(ThreadId.make(id))).thread);
    yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES (${id}, NULL, ${payload}, NULL)`;
  });
const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA journal_mode = WAL`;
  yield* migration;
  yield* mirrorRevision;
  yield* handoffOffers;
  yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT, payload_json TEXT NOT NULL, updated_at TEXT)`;
  for (const id of ["a", "b", "c"]) yield* insertThread(id);
});
const shell = (id: ThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const row = (yield* sql<{
      thread_id: string;
      deleted_at: string | null;
    }>`SELECT * FROM orchestration_v2_projection_threads WHERE thread_id = ${id}`)[0];
    return row === undefined
      ? null
      : ({
          id,
          deletedAt: row.deleted_at,
          runtimeMode: "full-access",
          interactionMode: "default",
        } as OrchestrationV2ThreadShell);
  });
const dependencies = (overrides: Partial<Threads.ThreadManagementService["Service"]> = {}) =>
  Layer.mergeAll(
    Layer.succeed(Environment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(here),
      getDescriptor: Effect.die("not used"),
    }),
    Layer.effect(
      Threads.ThreadManagementService,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return {
          getThreadShell: (id: ThreadId) =>
            shell(id).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
          ...overrides,
        } as Threads.ThreadManagementService["Service"];
      }),
    ),
  );
const run = <A, E>(
  program: Effect.Effect<A, E, LinkedThreads.LinkedThreads | SqlClient.SqlClient>,
  overrides: Partial<Threads.ThreadManagementService["Service"]> = {},
  filename = ":memory:",
) =>
  Effect.gen(function* () {
    yield* setup;
    return yield* program.pipe(
      Effect.provide(LinkedThreads.layer.pipe(Layer.provide(dependencies(overrides)))),
    );
  }).pipe(
    Effect.provide(
      NodeSqliteClient.layer({
        filename,
        readerWorker: filename !== ":memory:",
        readerFailureMode: "fail",
      }),
    ),
  );

it.effect("a key keeps its first handoff, and an older one never replaces a newer one", () =>
  run(
    Effect.gen(function* () {
      const service = yield* LinkedThreads.LinkedThreads;
      const handoff = (goal: string, offeredAt: string): LinkedThreadHandoff => ({
        schemaVersion: "t3.thread-handoff/v1",
        origin: { ...a, environmentLabel: "Here", title: "A" },
        destination: { ...b, environmentLabel: "Here", title: "B" },
        returnRoute: { kind: "same_environment", ...a },
        goal,
        scope: "One lane",
        status: "Ready",
        sourceRefs: [],
        offeredAt,
      });
      const older = handoff("Older", "2026-12-25T01:00:00.000Z");
      const newer = handoff("Newer", "2026-12-25T02:00:00.000Z");
      const offer = {
        owner: "thread:a",
        environmentId: here,
        requestKey: "key",
        input: "older",
        message: "Older text",
      };
      const first = { handoff: older, message: "Older text" };
      expect(yield* service.offer({ ...offer, handoff: older })).toEqual(first);
      const renamed = { ...offer, handoff: newer, message: "Renamed text" };
      expect(yield* service.offer(renamed)).toEqual(first);
      expect(yield* service.offer({ ...renamed, input: "newer" })).toBeNull();
      expect((yield* service.offer({ ...renamed, owner: "thread:c" }))?.handoff).toEqual(newer);
      const elsewhere = { ...renamed, environmentId: away };
      expect((yield* service.offer(elsewhere))?.handoff).toEqual(newer);

      const link = (value: LinkedThreadHandoff) =>
        service.link(user, {
          kind: "continuation",
          from: a,
          to: b,
          basis: "handoff",
          handoff: value,
        });
      yield* link(older);
      expect((yield* link(newer)).link.handoff).toEqual(newer);
      expect((yield* link(older)).link.handoff).toEqual(newer);
    }),
  ),
);

it.effect(
  "lists only the caller's own undeleted side chats without creating navigation links",
  () =>
    run(
      Effect.gen(function* () {
        const service = yield* LinkedThreads.LinkedThreads;
        const sql = yield* SqlClient.SqlClient;
        const actor = { type: "thread", threadId: a.threadId } as const;
        for (const id of ["diagram", "archived", "deleted", "nested", "ordinary"]) {
          yield* insertThread(id);
          const lineage = JSON.stringify({
            rootThreadId: a.threadId,
            parentThreadId: id === "nested" ? b.threadId : a.threadId,
            relationshipToParent: "fork",
            sideChat: id !== "ordinary",
          });
          yield* sql`UPDATE orchestration_v2_projection_threads
          SET payload_json = json_set(payload_json, '$.lineage', json(${lineage}), '$.title', ${id})
          WHERE thread_id = ${id}`;
        }
        yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.archivedAt', '2026-01-01T00:00:00.000Z')
        WHERE thread_id = 'archived'`;
        yield* sql`UPDATE orchestration_v2_projection_threads
        SET deleted_at = '2026-01-01T00:00:00.000Z' WHERE thread_id = 'deleted'`;
        const result = yield* service.list(actor, { thread: a });
        expect(result.links).toEqual([]);
        expect(result.sideChats).toHaveLength(2);
        expect(result.sideChats).toEqual(
          expect.arrayContaining([
            {
              threadId: "diagram",
              title: "diagram",
              archived: false,
              link: expect.stringContaining("diagram"),
            },
            {
              threadId: "archived",
              title: "archived",
              archived: true,
              link: expect.stringContaining("archived"),
            },
          ]),
        );
        const page = yield* service.list(actor, { thread: a, limit: 1 });
        expect(page.sideChats).toHaveLength(1);
        expect(page.truncated).toBe(true);
        expect((yield* service.list(user, { thread: a })).sideChats).toBeUndefined();
        expect(
          (yield* service.list({ type: "thread", threadId: b.threadId }, { thread: a })).sideChats,
        ).toBeUndefined();
      }),
    ),
);

it.effect("keeps launch claims invisible until creation, and never revives a removed claim", () =>
  run(
    Effect.gen(function* () {
      const service = yield* LinkedThreads.LinkedThreads;
      const input = {
        from: a,
        toThreadId: ThreadId.make("pending"),
        launchCommandId: "create:pending",
        actor: user,
      };
      const id = yield* service.claimLaunch(input);
      expect((yield* service.list(user, { thread: a })).links).toEqual([]);
      yield* insertThread("pending");
      expect((yield* service.list(user, { thread: a })).links.map((link) => link.linkId)).toEqual([
        id,
      ]);
      yield* service.unlink(user, { linkId: id });
      yield* service.claimLaunch(input);
      expect((yield* service.list(user, { thread: a })).links).toEqual([]);
    }),
  ),
);

it.effect(
  "rejects self links and cycles, preserves acceptance, and requires explicit relink after unlink",
  () =>
    run(
      Effect.gen(function* () {
        const service = yield* LinkedThreads.LinkedThreads;
        expect(
          (yield* service
            .link(user, { kind: "peer", from: a, to: a, basis: "manual" })
            .pipe(Effect.flip)).reason,
        ).toBe("self_link");
        const first = yield* service.link(user, {
          kind: "continuation",
          from: a,
          to: b,
          basis: "manual",
        });
        yield* service.link(user, { kind: "continuation", from: b, to: c, basis: "manual" });
        expect(
          (yield* service
            .link(user, { kind: "continuation", from: c, to: a, basis: "manual" })
            .pipe(Effect.flip)).reason,
        ).toBe("cycle");
        expect(
          (yield* service
            .accept({ type: "thread", threadId: a.threadId }, { from: a, to: b })
            .pipe(Effect.flip)).reason,
        ).toBe("not_receiver");
        yield* service.accept({ type: "thread", threadId: b.threadId }, { from: a, to: b });
        expect(
          (yield* service.link(user, { kind: "continuation", from: a, to: b, basis: "handoff" }))
            .link.acceptance,
        ).toBe("accepted");
        yield* service.unlink(user, { linkId: first.link.linkId });
        expect((yield* service.accept(user, { from: a, to: b }).pipe(Effect.flip)).reason).toBe(
          "not_found",
        );
        expect(
          (yield* service.link(user, { kind: "continuation", from: a, to: b, basis: "manual" }))
            .link.acceptance,
        ).toBe("accepted");
      }),
    ),
);

it.effect("accept creates a missing receiver copy and linked actors need an exact origin", () =>
  run(
    Effect.gen(function* () {
      const service = yield* LinkedThreads.LinkedThreads;
      const from = endpoint("foreign", away);
      expect((yield* service.accept(user, { from, to: a })).link.acceptance).toBe("accepted");
      const actor = {
        type: "linked",
        sessionId: "link-session",
        label: "Peer",
        origin: null,
        fenced: false,
      } as const;
      expect(
        (yield* service
          .link(actor, { kind: "peer", from, to: a, basis: "manual" })
          .pipe(Effect.flip)).reason,
      ).toBe("forbidden");
      expect(
        (yield* service
          .link(
            { ...actor, origin: endpoint("other", away) },
            { kind: "peer", from, to: a, basis: "manual" },
          )
          .pipe(Effect.flip)).reason,
      ).toBe("forbidden");
      expect(
        (yield* service
          .link(
            { ...actor, origin: from, fenced: true },
            { kind: "peer", from, to: a, basis: "manual" },
          )
          .pipe(Effect.flip)).reason,
      ).toBe("forbidden");
      expect(
        (yield* service.link(
          { ...actor, origin: from },
          { kind: "peer", from, to: a, basis: "manual" },
        )).link.reverse,
      ).toBe("recorded");
    }),
  ),
);

it.effect("rejects origin-side user acceptance and requires the exact linked receiver", () =>
  run(
    Effect.gen(function* () {
      const service = yield* LinkedThreads.LinkedThreads;
      const to = endpoint("receiver", away);
      const input = { from: a, to };
      const actor = {
        type: "linked",
        sessionId: "receiver-session",
        label: "Peer",
        origin: to,
        fenced: false,
      } as const;
      expect((yield* service.accept(user, input).pipe(Effect.flip)).reason).toBe("not_receiver");
      for (const origin of [null, a, endpoint("wrong-receiver", away)]) {
        expect((yield* service.accept({ ...actor, origin }, input).pipe(Effect.flip)).reason).toBe(
          "not_receiver",
        );
      }
      expect((yield* service.list(user, { thread: a })).links).toEqual([]);
      const accepted = yield* service.accept(actor, input);
      expect(accepted.link.acceptance).toBe("accepted");
      expect(accepted.link.reverse).toBe("recorded");
    }),
  ),
);

it.effect("acceptance preserves evidence of the other copy independently of synchronization", () =>
  run(
    Effect.gen(function* () {
      const service = yield* LinkedThreads.LinkedThreads;
      const cases = [
        { before: "recorded", next: "unavailable", expected: "recorded" },
        { before: "recorded", next: "unknown", expected: "recorded" },
        { before: "recorded", next: undefined, expected: "recorded" },
        { before: "unknown", next: "unavailable", expected: "unavailable" },
        { before: "unknown", next: "recorded", expected: "recorded" },
        { before: "unavailable", next: "unknown", expected: "unavailable" },
        { before: "unavailable", next: "recorded", expected: "recorded" },
      ] as const;
      for (const [index, testCase] of cases.entries()) {
        const from = endpoint(`foreign-${index}`, away);
        yield* service.link(user, {
          kind: "continuation",
          from,
          to: a,
          basis: "handoff",
          reverse: testCase.before,
        });
        const accepted = yield* service.accept(user, {
          from,
          to: a,
          ...(testCase.next === undefined ? {} : { reverse: testCase.next }),
        });
        expect(accepted.link.acceptance).toBe("accepted");
        expect(accepted.link.reverse).toBe(testCase.expected);
        expect(
          (yield* service.list(user, { thread: a })).links.find(
            (link) => link.linkId === accepted.link.linkId,
          )?.reverse,
        ).toBe(testCase.expected);
      }
      expect(
        (yield* service.accept(user, { from: b, to: c, reverse: "unavailable" })).link.reverse,
      ).toBe("local");
    }),
  ),
);

it.effect("lists deduplicated siblings with truncation and hides deleted endpoints", () =>
  run(
    Effect.gen(function* () {
      const service = yield* LinkedThreads.LinkedThreads;
      yield* service.claimLaunch({
        from: a,
        toThreadId: b.threadId,
        launchCommandId: "create:b",
        actor: user,
      });
      yield* service.claimLaunch({
        from: a,
        toThreadId: c.threadId,
        launchCommandId: "create:c",
        actor: user,
      });
      yield* service.claimLaunch({
        from: a,
        toThreadId: b.threadId,
        launchCommandId: "create:b",
        actor: user,
      });
      expect((yield* service.list(user, { thread: a })).links.length).toBe(2);
      expect(
        (yield* service.list(user, { thread: b })).siblings.map((s) => s.link.to.threadId),
      ).toEqual([c.threadId]);
      expect((yield* service.list(user, { thread: a, limit: 1 })).truncated).toBe(true);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = 'now' WHERE thread_id = 'c'`;
      expect((yield* service.list(user, { thread: b })).siblings).toEqual([]);
    }),
  ),
);

it("pins peer identity ordering and directed identity separation", () => {
  expect(linkedThreadIdentity("peer", a, b)).toEqual(linkedThreadIdentity("peer", b, a));
  expect(linkedThreadIdentity("launch", a, b).linkId).not.toBe(
    linkedThreadIdentity("launch", b, a).linkId,
  );
  expect(linkedThreadIdentity("continuation", a, b).linkId).not.toBe(
    linkedThreadIdentity("launch", a, b).linkId,
  );
});

it.effect("recovers only exact per-thread evidence and preserves removal", () => {
  const base = (id: string): OrchestrationV2ThreadProjection => {
    const projection = idleThreadProjection(liveThreadShell(ThreadId.make(id)));
    return {
      ...projection,
      thread: { ...projection.thread, createdBy: "agent", creationSource: "mcp" },
    };
  };
  const message = (id: string, threadId: string) => ({
    id: MessageId.make(id),
    threadId: ThreadId.make(threadId),
    senderThreadId: b.threadId,
    role: "user" as const,
    text: "task",
    attachments: [],
    streaming: false,
    createdBy: "agent" as const,
    creationSource: "mcp" as const,
    runId: null,
    nodeId: null,
    createdAt: DateTime.makeUnsafe("2026-10-24T12:00:00Z"),
    updatedAt: DateTime.makeUnsafe("2026-10-24T12:00:00Z"),
  });
  const created = { type: "thread_created", targetThreadId: c.threadId } as Extract<
    OrchestrationV2TurnItem,
    { type: "thread_created" }
  >;
  const reads: string[] = [];
  const projections = new Map<string, OrchestrationV2ThreadProjection>([
    ["a", { ...base("a"), messages: [message("a", "a")] }],
    ["b", { ...base("b"), turnItems: [created] }],
    ["c", { ...base("c"), messages: [message("first-c", "c")] }],
  ]);
  return run(
    Effect.gen(function* () {
      const service = yield* LinkedThreads.LinkedThreads;
      const exact = yield* service.recover(user, { threadId: a.threadId });
      expect(exact.evidence).toBe("launch_first_message");
      expect((yield* service.recover(user, { threadId: c.threadId })).evidence).toBe(
        "created_thread_record",
      );
      expect((yield* service.recover(user, { threadId: b.threadId })).outcome).toBe(
        "no_exact_evidence",
      );
      expect((yield* service.recover(user, { threadId: a.threadId })).outcome).toBe(
        "already_recorded",
      );
      yield* service.unlink(user, { linkId: exact.link!.linkId });
      expect((yield* service.recover(user, { threadId: a.threadId })).outcome).toBe(
        "previously_removed",
      );
      expect(reads.every((id) => ["a", "b", "c"].includes(id))).toBe(true);
    }),
    {
      getThreadProjection: (id) => {
        reads.push(id);
        return Effect.succeed(projections.get(id)!);
      },
    },
  );
});

it.effect("records old-peer origins one-sided and retains tombstones on replay", () =>
  run(
    Effect.gen(function* () {
      const service = yield* LinkedThreads.LinkedThreads;
      const request = {
        from: a,
        to: endpoint("remote", away),
        title: "Remote",
        environmentLabel: "Peer",
        actor: user,
      };
      const old = yield* service.recordRemoteLaunch(request);
      expect(old).toMatchObject({ state: "recorded", reverse: "unavailable" });
      expect((yield* service.list(user, { thread: a })).links.length).toBe(1);
      yield* service.unlink(user, { linkId: old.linkId });
      yield* service.recordRemoteLaunch({
        ...request,
        reported: { linkId: old.linkId, state: "recorded" },
      });
      expect((yield* service.list(user, { thread: a })).links).toEqual([]);
    }),
  ),
);

it.effect("authorizes list reads from metadata without constructing historical shells", () => {
  let reading = false;
  return run(
    Effect.gen(function* () {
      const service = yield* LinkedThreads.LinkedThreads;
      const sql = yield* SqlClient.SqlClient;
      const remote = endpoint("origin", away);
      const actor = {
        type: "linked",
        sessionId: "session",
        label: "Peer",
        origin: remote,
        fenced: true,
      } as const;
      yield* service.link(user, { kind: "peer", from: remote, to: a, basis: "manual" });
      reading = true;
      expect(
        (yield* service.list(user, { thread: endpoint("missing") }).pipe(Effect.flip)).reason,
      ).toBe("endpoint_not_found");
      expect((yield* service.list(actor, { thread: remote }).pipe(Effect.flip)).reason).toBe(
        "forbidden",
      );
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.linkOrigin', json(${JSON.stringify({ sessionId: "session", label: "Peer" })})) WHERE thread_id = 'a'`;
      expect((yield* service.list(actor, { thread: remote })).links).toHaveLength(1);
      expect(
        (yield* service
          .list({ ...actor, sessionId: "other" }, { thread: remote })
          .pipe(Effect.flip)).reason,
      ).toBe("forbidden");
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.deletedAt', '2026-01-01T00:00:00.000Z'), deleted_at = '2026-01-01T00:00:00.000Z' WHERE thread_id = 'a'`;
      expect((yield* service.list(user, { thread: a }).pipe(Effect.flip)).reason).toBe(
        "endpoint_not_found",
      );
    }),
    {
      getThreadShell: (id) =>
        reading
          ? Effect.die("List reads must not construct a shell")
          : Effect.succeed(liveThreadShell(id)),
    },
  );
});

it.effect("a read-only linked MCP client can inspect a local thread but cannot change links", () =>
  run(
    Effect.gen(function* () {
      const service = yield* LinkedThreads.LinkedThreads;
      const existing = yield* service.link(user, {
        kind: "continuation",
        from: a,
        to: b,
        basis: "manual",
      });
      const scope: Invocation.McpInvocationScope = {
        environmentId: here,
        issuedAt: 1,
        requestNamespace: "client:reader",
        capabilities: new Set(["orchestration"]),
        thread: undefined,
        client: { sessionId: "reader", label: "Peer", access: "read-only", linked: true },
      };
      const tools = Toolkit.make(ThreadLinksTool, ThreadLinkTool);
      const dependencies = Layer.mergeAll(
        liveThreadsLayer,
        Layer.mock(Orchestrator.OrchestratorMcpService)({}),
        Layer.mock(PeerForwarding.PeerForwarding)({}),
        Layer.succeed(LinkedThreads.LinkedThreads, service),
        Layer.succeed(Invocation.McpInvocationContext, scope),
      );
      const toolkit = yield* tools.pipe(
        Effect.provide(
          HandlersLayer.layer(
            toLayer(tools, {
              t3_thread_links: threadLinksHandler,
              t3_thread_link: threadLinkHandler,
            }),
          ).pipe(Layer.provide(dependencies)),
        ),
      );
      const read = yield* toolkit
        .handle("t3_thread_links", { threadId: b.threadId })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      expect(read.at(-1)).toMatchObject({
        isFailure: false,
        result: { links: [{ linkId: existing.link.linkId, acceptance: "offered" }] },
      });
      for (const input of [
        { action: "link", kind: "peer", from: b, to: c },
        { action: "unlink", linkId: existing.link.linkId },
        { action: "accept", from: a, to: b },
        { action: "recover", threadId: b.threadId },
      ] as const) {
        const result = yield* toolkit
          .handle("t3_thread_link", input)
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
        expect(result.at(-1)).toMatchObject({
          isFailure: true,
          result: {
            code: "capability_denied",
            message: expect.stringContaining("read-only access"),
          },
        });
      }
      expect((yield* service.list(user, { thread: b })).links).toEqual([existing.link]);
    }),
  ),
);

it.effect(
  "lists on the reader while the writer is occupied and preserves write-transaction affinity",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "linked-thread-reads-" });
        yield* run(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const service = yield* LinkedThreads.LinkedThreads;
            yield* service.link(user, { kind: "peer", from: a, to: b, basis: "manual" });
            const acquired = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            const writer = yield* Effect.forkChild(
              sql.withTransaction(
                Effect.gen(function* () {
                  yield* Deferred.succeed(acquired, undefined);
                  yield* Deferred.await(release);
                }),
              ),
            );
            yield* Deferred.await(acquired);
            const result = yield* service
              .list(user, { thread: a })
              .pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
            expect(result.links).toHaveLength(1);
            yield* Fiber.join(writer);
            yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* insertThread("uncommitted");
                yield* service.link(user, {
                  kind: "peer",
                  from: a,
                  to: endpoint("uncommitted"),
                  basis: "manual",
                });
                expect(
                  (yield* service.list(user, { thread: endpoint("uncommitted") })).links,
                ).toHaveLength(1);
              }),
            );
          }),
          {},
          path.join(directory, "state.sqlite"),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a linked caller with a bound origin lists links for its own thread", () =>
  run(
    Effect.gen(function* () {
      const service = yield* LinkedThreads.LinkedThreads;
      const origin = endpoint("origin", away);
      yield* service.link(user, { kind: "peer", from: origin, to: a, basis: "manual" });
      const linked: Invocation.McpInvocationScope = {
        environmentId: here,
        issuedAt: 1,
        requestNamespace: "client:link-session",
        capabilities: new Set(["orchestration"]),
        thread: undefined,
        client: { sessionId: "link-session", label: "Peer", access: "full-access", linked: true },
      };
      const callerFor = (scope: Invocation.McpInvocationScope) =>
        ({ scope, caller: undefined }) as unknown as Caller;
      // The origin the forwarding side attaches is what binds the caller's own thread here.
      const bound = withLinkedMessageOrigin(
        linked,
        encodeLinkedMessageOrigin({
          schemaVersion: "t3.linked-message-origin/v1",
          environmentId: away,
          thread: { threadId: origin.threadId, title: "Origin" },
        }),
      );
      expect(bound).toBeDefined();
      const listed = yield* service.list(actorFromCaller(callerFor(bound!)), { thread: origin });
      expect(listed.links).toHaveLength(1);
      expect([listed.links[0]!.from, listed.links[0]!.to]).toEqual(
        expect.arrayContaining([origin, a]),
      );
      // Without the origin header the same caller is refused.
      const refused = yield* service
        .list(actorFromCaller(callerFor(linked)), { thread: origin })
        .pipe(Effect.flip);
      expect(refused.message).toBe("A linked caller needs a bound origin thread.");
    }),
  ),
);
