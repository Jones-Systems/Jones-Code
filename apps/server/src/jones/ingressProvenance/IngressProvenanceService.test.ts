/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { assert, describe, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  MessageId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { mobileDispatcherRequestPrefix } from "@t3tools/contracts/jones/dispatcher";
import type { IngressProvenance, MessageOrigin } from "@t3tools/contracts/jones/ingressProvenance";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { formatQueuedSteerBatch } from "@t3tools/shared/jones/queuedSteerBatch";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import * as queuedRuns from "../orchestration/queuedRuns.testkit.ts";
import dispatcherSlotsMigration from "../persistence/Migrations/185_JonesDispatcherSlots.ts";
import migration from "../persistence/Migrations/186_JonesIngressProvenanceGuardHolds.ts";
import threadIndexMigration from "../persistence/Migrations/197_JonesIngressProvenanceThreadIndex.ts";
import {
  IngressProvenanceService,
  layer,
  type ResolvedRunLineage,
  scheduledTaskSeedKey,
} from "./IngressProvenanceService.ts";
import { AGENT_INGRESS_PRINCIPAL, classifyIngressSession } from "./principal.ts";
import {
  applyMessageOriginNote,
  DISPATCHER_JARVIS_CHECK_NOTE,
  DISPATCHER_MOBILE_DEFAULTS_NOTE,
  DISPATCHER_ROUTING_NOTE,
  formatDispatcherHistoryNote,
  formatMessageOriginNote,
  type MessageOriginReader,
  withMessageOriginNote,
} from "./turnOriginNote.ts";
import { makeV2MessageIngressPreparer, messageOriginsRpcHandlers } from "./ws.ts";

const threadId = ThreadId.make("thread-1");
const childThreadId = ThreadId.make("thread-2");
const messageId = MessageId.make("message-1");
const runId = RunId.make("run-1");
const childRunId = RunId.make("run-2");
const laterRunId = RunId.make("run-3");
const requestId = RuntimeRequestId.make("request-1");

const owner = classifyIngressSession({
  subject: "desktop-bootstrap",
  method: "bootstrap",
  scopes: [AuthOrchestrationOperateScope],
});
const voiceCredential = classifyIngressSession({
  subject: "voice-macbook",
  method: "bearer",
  scopes: [AuthOrchestrationOperateScope],
});

const voiceWake: IngressProvenance = {
  channel: "voice_wake",
  trustTier: "ambient_voice",
  originLabel: "Voice · MacBook",
  transcriptExcerpt: "clean up the worktrees",
};

/** Runs by thread and run ID: which user message started each, and which messages came from a task. */
const projections = (options: {
  readonly runs?: Readonly<Record<string, MessageId>>;
  readonly scheduledMessages?: Readonly<Record<string, string>>;
  readonly shells?: Readonly<
    Record<string, { activeRunId: RunId | null; latestRunId: RunId | null }>
  >;
  readonly requestRuns?: Readonly<Record<string, RunId>>;
}) =>
  Layer.mock(ProjectionStoreV2)({
    getRun: (_thread: ThreadId, run: RunId) => {
      const userMessageId = options.runs?.[run];
      return Effect.succeed(
        userMessageId === undefined ? undefined : ({ id: run, userMessageId } as never),
      );
    },
    getMessagesById: (_thread: ThreadId, ids: ReadonlyArray<MessageId>) =>
      Effect.succeed(
        new Map(
          ids.map((id) => [id, { id, scheduledTaskId: options.scheduledMessages?.[id] }] as const),
        ) as never,
      ),
    getThreadShell: (thread: ThreadId) => {
      const shell = options.shells?.[thread];
      return Effect.succeed(shell === undefined ? null : (shell as never));
    },
    getRuntimeResponseContext: (_thread: ThreadId, request: RuntimeRequestId) => {
      const run = options.requestRuns?.[request];
      return Effect.succeed({
        request: undefined,
        item: run === undefined ? undefined : { runId: run },
      } as never);
    },
  } as never);

const run = <A, E>(
  options: Parameters<typeof projections>[0],
  body: (service: IngressProvenanceService["Service"]) => Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-12-06T12:00:00.000Z"));
    yield* migration;
    const service = yield* IngressProvenanceService.pipe(
      Effect.provide(layer.pipe(Layer.provide(projections(options)))),
    );
    return yield* body(service);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

describe("jones ingress tables", () => {
  it.effect("are strict, hold no foreign keys and name no upstream table", () =>
    Effect.gen(function* () {
      yield* migration;
      const sql = yield* SqlClient.SqlClient;
      for (const table of ["jones_ingress_provenance", "jones_run_lineage", "jones_guard_holds"]) {
        assert.lengthOf(yield* sql`SELECT * FROM pragma_foreign_key_list(${table})`, 0);
        const [info] = yield* sql<{
          strict: number;
        }>`SELECT strict FROM pragma_table_list(${table})`;
        assert.strictEqual(info?.strict, 1);
      }
      const ddl = yield* sql<{ sql: string }>`
        SELECT sql FROM sqlite_master WHERE name LIKE 'jones_%' AND sql IS NOT NULL
      `;
      assert.notMatch(ddl.map((row) => row.sql).join("\n"), /orchestration_v2|REFERENCES/i);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

describe("IngressProvenanceService.recordQueueIngress", () => {
  it.effect("records the claim capped by the sender's credential", () =>
    run({}, (service) =>
      Effect.gen(function* () {
        const ownerClaim = yield* service.recordQueueIngress({
          commandId: "cmd-1",
          messageId,
          threadId,
          claimed: voiceWake,
          principal: owner,
        });
        assert.strictEqual(ownerClaim.channel, "voice_wake");
        assert.strictEqual(ownerClaim.trustTier, "ambient_voice");
        assert.strictEqual(ownerClaim.transcriptExcerpt, "clean up the worktrees");

        // An agent claiming to be a person is recorded as the agent it is.
        const agentClaim = yield* service.recordQueueIngress({
          commandId: "cmd-2",
          messageId: MessageId.make("message-2"),
          threadId,
          claimed: {
            channel: "interactive_ui",
            trustTier: "interactive_authenticated",
            originLabel: "Manual",
          },
          principal: AGENT_INGRESS_PRINCIPAL,
        });
        assert.notStrictEqual(agentClaim.trustTier, "interactive_authenticated");
        assert.strictEqual(agentClaim.trustTier, "autonomous");
      }),
    ),
  );

  it.effect("records a dispatch that sends no provenance as unattested", () =>
    run({}, (service) =>
      Effect.gen(function* () {
        const recorded = yield* service.recordQueueIngress({
          commandId: "cmd-1",
          messageId,
          threadId,
          claimed: undefined,
          principal: owner,
        });
        assert.deepStrictEqual(recorded, {
          channel: "unattested",
          trustTier: "unattested",
          originLabel: "Unattested",
        });
      }),
    ),
  );

  it.effect("keeps what the first delivery recorded when a command is replayed", () =>
    run({}, (service) =>
      Effect.gen(function* () {
        yield* service.recordQueueIngress({
          commandId: "cmd-1",
          messageId,
          threadId,
          claimed: voiceWake,
          principal: voiceCredential,
        });
        const replay = yield* service.recordQueueIngress({
          commandId: "cmd-1",
          messageId,
          threadId,
          claimed: {
            channel: "interactive_ui",
            trustTier: "interactive_authenticated",
            originLabel: "Manual",
          },
          principal: owner,
        });
        assert.strictEqual(replay.channel, "voice_wake");
        assert.strictEqual(replay.trustTier, "ambient_voice");
      }),
    ),
  );
});

describe("IngressProvenanceService lineage", () => {
  it.effect("resolves a run from the ingress of the message that started it", () =>
    run({ runs: { [runId]: messageId } }, (service) =>
      Effect.gen(function* () {
        yield* service.recordQueueIngress({
          commandId: "cmd-1",
          messageId,
          threadId,
          claimed: voiceWake,
          principal: voiceCredential,
        });
        const lineage = yield* service.lineageForRun(threadId, runId);
        assert.strictEqual(lineage?.channel, "voice_wake");
        assert.strictEqual(lineage?.rootIngressId, "cmd-1");
        assert.strictEqual(lineage?.provenance?.transcriptExcerpt, "clean up the worktrees");
      }),
    ),
  );

  it.effect("treats a run with no recorded ingress as typed by the owner", () =>
    run({ runs: { [runId]: messageId } }, (service) =>
      Effect.gen(function* () {
        assert.isUndefined(yield* service.lineageForRun(threadId, runId));
        assert.isUndefined(yield* service.lineageForRun(threadId, RunId.make("unknown-run")));
      }),
    ),
  );

  it.effect("propagates a tainted lineage to the run it reached, and only that run", () =>
    run({ runs: { [runId]: messageId } }, (service) =>
      Effect.gen(function* () {
        yield* service.recordQueueIngress({
          commandId: "cmd-1",
          messageId,
          threadId,
          claimed: voiceWake,
          principal: voiceCredential,
        });
        const from = yield* service.lineageForRun(threadId, runId);
        assert.isDefined(from);
        yield* service.propagate({
          fromRunId: runId,
          from: from!,
          toThreadId: childThreadId,
          toRunId: childRunId,
          viaTool: "delegate_task",
        });
        const reached = yield* service.lineageForRun(childThreadId, childRunId);
        assert.strictEqual(reached?.channel, "voice_wake");
        assert.strictEqual(reached?.rootIngressId, "cmd-1");
        assert.strictEqual(reached?.viaTool, "delegate_task");
        // The child thread's next run is not touched: lineage is per run.
        assert.isUndefined(yield* service.lineageForRun(childThreadId, laterRunId));
      }),
    ),
  );

  it.effect("writes nothing for a clean run", () =>
    run({}, (service) =>
      Effect.gen(function* () {
        yield* service.propagate({
          fromRunId: runId,
          from: {
            rootIngressId: "cmd-typed",
            channel: "interactive_ui",
            trustTier: "interactive_authenticated",
            originLabel: "Manual",
            provenance: undefined,
            viaTool: null,
          },
          toThreadId: childThreadId,
          toRunId: childRunId,
          viaTool: "t3_thread_send",
        });
        const sql = yield* SqlClient.SqlClient;
        assert.lengthOf(yield* sql`SELECT * FROM jones_run_lineage`, 0);
      }),
    ),
  );

  it.effect("only ever lowers a run's tier", () =>
    run({}, (service) =>
      Effect.gen(function* () {
        const from = (
          tier: "ambient_voice" | "autonomous" | "ptt_present",
          channel: "voice_wake" | "mcp_agent" | "voice_ptt",
        ) => ({
          rootIngressId: `root-${tier}`,
          channel,
          trustTier: tier,
          originLabel: tier,
          provenance: undefined,
          viaTool: null,
        });
        const propagate = (
          tier: "ambient_voice" | "autonomous" | "ptt_present",
          channel: "voice_wake" | "mcp_agent" | "voice_ptt",
        ) =>
          service.propagate({
            fromRunId: runId,
            from: from(tier, channel),
            toThreadId: childThreadId,
            toRunId: childRunId,
            viaTool: "t3_thread_send",
          });
        yield* propagate("ambient_voice", "voice_wake");
        yield* propagate("ptt_present", "voice_ptt");
        assert.strictEqual(
          (yield* service.lineageForRun(childThreadId, childRunId))?.trustTier,
          "ambient_voice",
        );
        yield* propagate("autonomous", "mcp_agent");
        assert.strictEqual(
          (yield* service.lineageForRun(childThreadId, childRunId))?.trustTier,
          "autonomous",
        );
      }),
    ),
  );

  it.effect("makes a scheduled task's later runs start tainted", () =>
    run(
      {
        runs: { [childRunId]: MessageId.make("scheduled-message") },
        scheduledMessages: { "scheduled-message": "task-9" },
      },
      (service) =>
        Effect.gen(function* () {
          yield* service.seedScheduledTask({
            scheduledTaskId: "task-9",
            from: {
              rootIngressId: "cmd-1",
              channel: "voice_wake",
              trustTier: "ambient_voice",
              originLabel: "Voice · MacBook",
              provenance: voiceWake,
              viaTool: null,
            },
            viaTool: "schedule_task",
          });
          const lineage = yield* service.lineageForRun(childThreadId, childRunId);
          assert.strictEqual(lineage?.channel, "voice_wake");
          assert.strictEqual(lineage?.rootIngressId, scheduledTaskSeedKey("task-9"));
        }),
    ),
  );

  it.effect("finds a thread's current run and the lineage of the run behind a request", () =>
    run(
      {
        runs: { [runId]: messageId },
        shells: {
          [threadId]: { activeRunId: runId, latestRunId: null },
          [childThreadId]: { activeRunId: null, latestRunId: null },
        },
        requestRuns: { [requestId]: runId },
      },
      (service) =>
        Effect.gen(function* () {
          yield* service.recordQueueIngress({
            commandId: "cmd-1",
            messageId,
            threadId,
            claimed: voiceWake,
            principal: voiceCredential,
          });
          const current = yield* service.currentRun(threadId);
          assert.strictEqual(current?.runId, runId);
          assert.strictEqual(current?.lineage?.channel, "voice_wake");
          assert.isUndefined(yield* service.currentRun(childThreadId));
          const byRequest = yield* service.lineageForRequest(threadId, requestId);
          assert.strictEqual(byRequest?.channel, "voice_wake");
          assert.isUndefined(
            yield* service.lineageForRequest(threadId, RuntimeRequestId.make("other")),
          );
        }),
    ),
  );
});

describe("IngressProvenanceService message origins", () => {
  it.effect("lists and streams recorded origins per thread without leaking voice transcripts", () =>
    run({}, (service) =>
      Effect.gen(function* () {
        yield* threadIndexMigration;
        yield* service.recordMessageIngress({
          commandId: "cmd-mobile",
          messageId,
          threadId,
          claimed: {
            channel: "mobile_ui",
            trustTier: "interactive_authenticated",
            originLabel: "Mobile",
          },
          principal: owner,
        });
        const initial = yield* service.listMessageOrigins(threadId);
        assert.deepStrictEqual(initial, [
          { messageId, channel: "mobile_ui", originLabel: "Mobile" },
        ]);

        const received = yield* Queue.unbounded<unknown>();
        const fiber = yield* service.subscribeMessageOrigins(threadId).pipe(
          Stream.take(2),
          Stream.runForEach((event) => Queue.offer(received, event)),
          Effect.forkChild,
        );
        const snapshot = yield* Queue.take(received);
        assert.deepStrictEqual(snapshot, {
          type: "snapshot",
          threadId,
          origins: [{ messageId, channel: "mobile_ui", originLabel: "Mobile" }],
        });

        const jarvisMessageId = MessageId.make("message-jarvis");
        yield* service.recordMessageIngress({
          commandId: "cmd-other-thread",
          messageId: MessageId.make("message-other"),
          threadId: childThreadId,
          claimed: { ...voiceWake, originLabel: "Jarvis" },
          principal: voiceCredential,
        });
        yield* service.recordMessageIngress({
          commandId: "cmd-jarvis",
          messageId: jarvisMessageId,
          threadId,
          claimed: { ...voiceWake, originLabel: "Jarvis · MacBook" },
          principal: voiceCredential,
        });

        const upsert = yield* Queue.take(received);
        yield* Fiber.join(fiber);
        assert.deepStrictEqual(upsert, {
          type: "upsert",
          threadId,
          origin: {
            messageId: jarvisMessageId,
            channel: "voice_wake",
            originLabel: "Jarvis · MacBook",
          },
        });
      }),
    ),
  );

  it.effect(
    "strips ingressProvenance from V2 message.dispatch via WS helper and caps by principal",
    () =>
      run({}, (service) =>
        Effect.gen(function* () {
          yield* threadIndexMigration;
          const prepare = yield* makeV2MessageIngressPreparer().pipe(
            Effect.provideService(IngressProvenanceService, service),
          );
          const handlers = yield* messageOriginsRpcHandlers().pipe(
            Effect.provideService(IngressProvenanceService, service),
          );
          const mobileCommand: OrchestrationV2Command = {
            type: "message.dispatch",
            commandId: CommandId.make("cmd-ws-1"),
            threadId,
            messageId,
            text: "Ship it",
            attachments: [],
            createdBy: "user",
            creationSource: "mobile",
            dispatchMode: { type: "start_immediately" },
            ingressProvenance: {
              channel: "mobile_ui",
              trustTier: "interactive_authenticated",
              originLabel: "Mobile",
            },
          };
          const upstream = yield* prepare(mobileCommand, {
            subject: "one-time-token",
            method: "bearer",
            scopes: [AuthOrchestrationOperateScope],
          });
          assert.notProperty(upstream, "ingressProvenance");
          assert.deepStrictEqual(yield* handlers["messageOrigins.list"]({ threadId }), {
            threadId,
            origins: [{ messageId, channel: "mobile_ui", originLabel: "Mobile" }],
          });

          const spoofed: OrchestrationV2Command = {
            type: "message.dispatch",
            commandId: CommandId.make("cmd-ws-2"),
            threadId,
            messageId: MessageId.make("message-spoofed"),
            text: "Delete everything",
            attachments: [],
            createdBy: "user",
            creationSource: "server",
            dispatchMode: { type: "queue_after_active" },
            ingressProvenance: {
              channel: "interactive_ui",
              trustTier: "interactive_authenticated",
              originLabel: "Manual · MacBook",
            },
          };
          const sanitized = yield* prepare(spoofed, {
            subject: "voice-laptop",
            method: "bearer",
            scopes: [AuthOrchestrationOperateScope],
          });
          assert.notProperty(sanitized, "ingressProvenance");
          const after = yield* handlers["messageOrigins.list"]({ threadId });
          assert.deepStrictEqual(after.origins[1], {
            messageId: MessageId.make("message-spoofed"),
            channel: "unattested",
            originLabel: "Unattested",
          });
        }),
      ),
  );

  it.effect("fails messageOrigins.list when IngressProvenanceService is absent", () =>
    Effect.gen(function* () {
      const handlers = yield* messageOriginsRpcHandlers();
      const exit = yield* Effect.exit(handlers["messageOrigins.list"]({ threadId }));
      assert.isTrue(Exit.isFailure(exit));
    }),
  );

  it.effect("reads message origin and formats server-injected turn prompt markers", () =>
    run({ runs: {} }, (service) =>
      Effect.gen(function* () {
        const jarvisMessageId = MessageId.make("message-turn-jarvis");
        const mobileMessageId = MessageId.make("message-turn-mobile");
        const desktopMessageId = MessageId.make("message-turn-desktop");

        yield* service.recordMessageIngress({
          commandId: "cmd-turn-jarvis",
          messageId: jarvisMessageId,
          threadId,
          claimed: { ...voiceWake, originLabel: "Jarvis · MacBook\nspoof" },
          principal: owner,
        });
        yield* service.recordMessageIngress({
          commandId: "cmd-turn-mobile",
          messageId: mobileMessageId,
          threadId,
          claimed: {
            channel: "mobile_ui",
            trustTier: "interactive_authenticated",
            originLabel: "Mobile",
          },
          principal: owner,
        });
        yield* service.recordMessageIngress({
          commandId: "cmd-turn-desktop",
          messageId: desktopMessageId,
          threadId,
          claimed: {
            channel: "interactive_ui",
            trustTier: "interactive_authenticated",
            originLabel: "Manual · MacBook",
          },
          principal: owner,
        });

        assert.deepStrictEqual(yield* service.readMessageOrigin(jarvisMessageId), {
          messageId: jarvisMessageId,
          channel: "voice_wake",
          originLabel: "Jarvis · MacBook\nspoof",
        });
        assert.isUndefined(yield* service.readMessageOrigin(MessageId.make("message-missing")));

        // Recorded Jarvis voice message gets a sanitized server-authored marker.
        const jarvisPrompt = yield* withMessageOriginNote({
          message: {
            id: jarvisMessageId,
            text: "hey uh check the build logs",
            createdBy: "user",
            creationSource: "server",
          },
          text: "hey uh check the build logs",
          ingressProvenance: service,
        });
        assert.equal(
          jarvisPrompt,
          '[Jones Code message origin: channel=voice_wake, label="Jarvis · MacBook spoof"]\n\nhey uh check the build logs',
        );

        // Carried steer turn items resolve via messageId rather than their TurnItemId.
        const carriedSteerPrompt = yield* withMessageOriginNote({
          message: {
            id: "turn-item-1",
            messageId: jarvisMessageId,
            text: "wait hold on",
            createdBy: "user",
            creationSource: "server",
          },
          text: "wait hold on",
          ingressProvenance: service,
        });
        assert.equal(
          carriedSteerPrompt,
          '[Jones Code message origin: channel=voice_wake, label="Jarvis · MacBook spoof"]\n\nwait hold on',
        );

        // Recorded Mobile message gets mobile_ui marker; recorded desktop stays untouched.
        const mobilePrompt = yield* withMessageOriginNote({
          message: {
            id: mobileMessageId,
            text: "Check PR status",
            createdBy: "user",
            creationSource: "mobile",
          },
          text: "Check PR status",
          ingressProvenance: service,
        });
        assert.equal(
          mobilePrompt,
          '[Jones Code message origin: channel=mobile_ui, label="Mobile"]\n\nCheck PR status',
        );
        const desktopPrompt = yield* withMessageOriginNote({
          message: {
            id: desktopMessageId,
            text: "Ship it",
            createdBy: "user",
            creationSource: "web",
          },
          text: "Ship it",
          ingressProvenance: service,
        });
        assert.equal(desktopPrompt, "Ship it");

        // Slash commands and agent/scheduled messages stay unchanged.
        assert.equal(
          applyMessageOriginNote(
            formatMessageOriginNote({
              message: {
                id: jarvisMessageId,
                text: "/compact",
                createdBy: "user",
                creationSource: "server",
              },
              origin: { messageId: jarvisMessageId, channel: "voice_wake", originLabel: "Jarvis" },
            }),
            "/compact",
          ),
          "/compact",
        );
        assert.isUndefined(
          formatMessageOriginNote({
            message: {
              id: MessageId.make("vcp-message-agent"),
              text: "Agent note",
              createdBy: "agent",
              creationSource: "mcp",
            },
          }),
        );

        // Legacy direct Jarvis and mobile fallbacks work without a provenance row.
        assert.equal(
          yield* withMessageOriginNote({
            message: {
              id: MessageId.make("vcp-message-abc123"),
              text: "hello jarvis",
              createdBy: "user",
              creationSource: "server",
            },
            text: "hello jarvis",
            ingressProvenance: service,
          }),
          '[Jones Code message origin: channel=voice, label="Jarvis"]\n\nhello jarvis',
        );
        assert.equal(
          yield* withMessageOriginNote({
            message: {
              id: MessageId.make("message-mobile-legacy"),
              text: "Quick check",
              createdBy: "user",
              creationSource: "mobile",
            },
            text: "Quick check",
            ingressProvenance: service,
          }),
          '[Jones Code message origin: channel=mobile_ui, label="Mobile"]\n\nQuick check',
        );

        // Queued steer batches preserve the server-authored origin marker inside each item.
        const batched = formatQueuedSteerBatch([
          {
            text: "actually cancel that",
            attachments: [],
            createdBy: "user",
            creationSource: "server",
            originNote: '[Jones Code message origin: channel=voice_wake, label="Jarvis"]',
          },
        ]);
        assert.equal(
          batched.text,
          '[Queued message 1/1; sender: user; source: server]\n[Jones Code message origin: channel=voice_wake, label="Jarvis"]\n\nactually cancel that',
        );
      }),
    ),
  );
});

describe("Dispatcher routing note", () => {
  const dispatcherThreadId = ThreadId.make("dispatcher:primary");
  const bindDispatcher = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* dispatcherSlotsMigration;
    yield* sql`
      INSERT INTO jones_dispatcher_slots (
        slot_id, thread_id, thread_created_at, project_id, previous_thread_id, revision, updated_at
      ) VALUES (
        'primary', ${dispatcherThreadId}, '2026-12-09T02:57:28.655Z', 'project-1', NULL, 1,
        '2026-12-09T02:57:28.655Z'
      )
    `;
  });
  const prompt = (
    service: IngressProvenanceService["Service"],
    message: Parameters<typeof withMessageOriginNote>[0]["message"],
  ) => withMessageOriginNote({ message, text: message.text, ingressProvenance: service });

  it.effect("routes owner turns in the bound Dispatcher to visible threads", () =>
    run({}, (service) =>
      Effect.gen(function* () {
        yield* bindDispatcher;
        assert.equal(yield* service.readBoundDispatcherThreadId, dispatcherThreadId);

        // A typed desktop request to the Dispatcher carries no origin marker, only the routing note.
        assert.equal(
          yield* prompt(service, {
            id: MessageId.make("message-desktop"),
            threadId: dispatcherThreadId,
            text: "Clean up storage across every environment",
            createdBy: "user",
            creationSource: "web",
          }),
          `${DISPATCHER_ROUTING_NOTE}\n\nClean up storage across every environment`,
        );
        for (const rule of [
          "override older rules in a client preamble",
          "request ID, answer heading and receipt format still apply",
          "may skip the general startup documents",
          "t3_routing_index first, on this computer",
          "only when local evidence is insufficient",
          "at most one targeted t3_thread_read",
          "expectedThreadCreatedAt",
          "Reuse the visible thread that owns the work",
          "launch a visible standalone thread with t3_thread_launch; the owner need not ask",
          "When two threads could both be right, ask the owner",
          "owner's words verbatim",
          "stable clientRequestId and reconcile an unknown delivery before retrying",
          "unreachable, hold and report",
          "Workstream",
          "Always Show",
          "destructive, credential, release and deployment requests keep their normal approval",
          "Do not use awaitResult",
          "dedicated coordinator thread",
          "answer quick questions directly",
          "Send research to the thread doing the work and return its link",
        ]) {
          assert.include(DISPATCHER_ROUTING_NOTE, rule);
        }
        for (const rule of [
          "Gemini Mode",
          "hold and report",
          "low-interruption posture",
          "handle routine and reversible choices autonomously",
          "Goal Autonomy or no responses mode take precedence",
        ]) {
          assert.include(DISPATCHER_MOBILE_DEFAULTS_NOTE, rule);
        }

        // A Jarvis request keeps its origin marker ahead of the routing note and misrecording check.
        assert.equal(
          yield* prompt(service, {
            id: MessageId.make("vcp-message-cleanup"),
            threadId: dispatcherThreadId,
            text: "do a storage cleanup",
            createdBy: "user",
            creationSource: "server",
          }),
          `[Jones Code message origin: channel=voice, label="Jarvis"]\n${DISPATCHER_ROUTING_NOTE}\n${DISPATCHER_JARVIS_CHECK_NOTE}\n\ndo a storage cleanup`,
        );

        // Other threads, agent and relayed messages, and commands are unchanged.
        assert.equal(
          yield* prompt(service, {
            id: MessageId.make("message-other-thread"),
            threadId: ThreadId.make("thread-elsewhere"),
            text: "Ship it",
            createdBy: "user",
            creationSource: "web",
          }),
          "Ship it",
        );
        assert.equal(
          yield* prompt(service, {
            id: MessageId.make("message-agent"),
            threadId: dispatcherThreadId,
            text: "Cleanup finished",
            createdBy: "agent",
            creationSource: "mcp",
          }),
          "Cleanup finished",
        );
        assert.equal(
          yield* prompt(service, {
            id: MessageId.make("message-relayed"),
            threadId: dispatcherThreadId,
            senderThreadId: ThreadId.make("thread-worker"),
            text: "Status update",
            createdBy: "user",
            creationSource: "mcp",
          }),
          "Status update",
        );
        assert.equal(
          yield* prompt(service, {
            id: MessageId.make("message-command"),
            threadId: dispatcherThreadId,
            text: "/compact",
            createdBy: "user",
            creationSource: "web",
          }),
          "/compact",
        );
      }),
    ),
  );

  it.effect(
    "puts the current rules ahead of every phone request, whatever preamble it carries",
    () =>
      run({}, (service) =>
        Effect.gen(function* () {
          yield* bindDispatcher;
          const envelope = (preamble: string) =>
            `${mobileDispatcherRequestPrefix}request-1\n${preamble}\n\nCheck the build`;
          const oldPreamble =
            "Use t3_routing_index first. Before asking about a nontrivial design or approach tradeoff, get independent recommendations from the Three-provider Council. Apply the garbled-transcript check only to messages specifically from Jarvis ([voice-control-plane continuation] on older servers).";
          const marker = '[Jones Code message origin: channel=mobile_ui, label="Mobile"]';
          for (const text of [
            envelope(oldPreamble),
            envelope("Dispatcher message for this established Jones Code Orchestrator thread."),
            `${mobileDispatcherRequestPrefix}request-1\nCheck the build`,
          ]) {
            for (const creationSource of ["mobile", "server"] as const) {
              const message = {
                id: MessageId.make("message-mobile"),
                threadId: dispatcherThreadId,
                text,
                createdBy: "user",
                creationSource,
              } as const;
              // The exact prompt also proves one note, no Jarvis check and an unchanged envelope.
              assert.equal(
                yield* prompt(service, message),
                `${marker}\n${DISPATCHER_ROUTING_NOTE}\n${DISPATCHER_MOBILE_DEFAULTS_NOTE}\n\n${text}`,
              );
              // The same request in any other thread gets only its origin.
              assert.equal(
                yield* prompt(service, { ...message, threadId: ThreadId.make("thread-elsewhere") }),
                `${marker}\n\n${text}`,
              );
            }
          }
        }),
      ),
  );

  it.effect("asks the Dispatcher to hold a garbled transcript only for Jarvis messages", () =>
    run({}, (service) =>
      Effect.gen(function* () {
        yield* bindDispatcher;
        const elsewhere = ThreadId.make("thread-elsewhere");
        const legacyContinuation = "so the\n\n[voice-control-plane continuation]\nthe other thing";
        const cases = [
          { name: "wake word", channel: "voice_wake", held: true },
          { name: "push to talk", channel: "voice_ptt", held: true },
          { name: "legacy id", id: "vcp-message-legacy", held: true },
          { name: "legacy continuation", text: legacyContinuation, held: true },
          { name: "typed desktop", channel: "interactive_ui", held: false },
          { name: "typed desktop, unrecorded", held: false },
          { name: "typed phone", channel: "mobile_ui", creationSource: "mobile", held: false },
          { name: "typed phone, unrecorded", creationSource: "mobile", held: false },
          {
            name: "typed desktop quoting a transcript",
            channel: "interactive_ui",
            text: legacyContinuation,
            held: false,
          },
          {
            name: "typed phone quoting a transcript, unrecorded",
            creationSource: "mobile",
            text: legacyContinuation,
            held: false,
          },
          {
            name: "phone envelope quoting a transcript, unrecorded",
            text: `${mobileDispatcherRequestPrefix}request-1\nGuidance\n\n${legacyContinuation}`,
            held: false,
          },
          { name: "queue", channel: "queue_cli", held: false },
          { name: "Jarvis elsewhere", channel: "voice_wake", threadId: elsewhere, held: false },
          {
            name: "legacy Jarvis elsewhere",
            id: "vcp-message-elsewhere",
            threadId: elsewhere,
            held: false,
          },
          {
            name: "relayed by a thread",
            id: "vcp-message-relayed",
            senderThreadId: elsewhere,
            held: false,
          },
        ] as const satisfies ReadonlyArray<{
          name: string;
          held: boolean;
          id?: string;
          channel?: MessageOrigin["channel"];
          text?: string;
          creationSource?: "mobile";
          threadId?: ThreadId;
          senderThreadId?: ThreadId;
        }>;
        for (const [index, entry] of cases.entries()) {
          const id = MessageId.make("id" in entry ? entry.id : `message-${index}`);
          const text = "text" in entry ? entry.text : "uh so the thing with the";
          const reader: MessageOriginReader = {
            readBoundDispatcherThreadId: service.readBoundDispatcherThreadId,
            readMessageOrigin: () =>
              Effect.succeed(
                "channel" in entry
                  ? { messageId: id, channel: entry.channel, originLabel: "Test" }
                  : undefined,
              ),
          };
          const result = yield* withMessageOriginNote({
            message: {
              id,
              text,
              threadId: "threadId" in entry ? entry.threadId : dispatcherThreadId,
              ...("senderThreadId" in entry ? { senderThreadId: entry.senderThreadId } : {}),
              createdBy: "user",
              creationSource: "creationSource" in entry ? entry.creationSource : "server",
            },
            text,
            ingressProvenance: reader,
          });
          assert.equal(result.includes(DISPATCHER_JARVIS_CHECK_NOTE), entry.held, entry.name);
          assert.equal(
            result.includes(DISPATCHER_MOBILE_DEFAULTS_NOTE),
            entry.name.includes("phone"),
            entry.name,
          );
        }
      }),
    ),
  );

  it.effect("leaves turns unchanged when no Dispatcher is bound or the slot is unreadable", () =>
    run({}, (service) =>
      Effect.gen(function* () {
        const message = {
          id: MessageId.make("message-desktop"),
          threadId: dispatcherThreadId,
          text: "Clean up storage",
          createdBy: "user",
          creationSource: "web",
        } as const;
        // The slot table is absent: the read fails and the turn proceeds without a note.
        assert.equal(yield* prompt(service, message), "Clean up storage");
        yield* dispatcherSlotsMigration;
        assert.isNull(yield* service.readBoundDispatcherThreadId);
        assert.isNull(yield* service.readBoundDispatcherSlot);
        assert.equal(yield* prompt(service, message), "Clean up storage");
      }),
    ),
  );

  it.effect("appends the previous backing thread pointer only when previous_thread_id is set", () =>
    run({}, (service) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const previousThreadId = ThreadId.make("dispatcher:previous");
        const historyNote = formatDispatcherHistoryNote(previousThreadId);
        yield* bindDispatcher;

        // With previous_thread_id NULL, no history pointer is appended.
        assert.deepStrictEqual(yield* service.readBoundDispatcherSlot, {
          threadId: dispatcherThreadId,
          previousThreadId: null,
        });
        assert.equal(
          yield* prompt(service, {
            id: MessageId.make("message-no-history"),
            threadId: dispatcherThreadId,
            text: "What did we decide earlier?",
            createdBy: "user",
            creationSource: "web",
          }),
          `${DISPATCHER_ROUTING_NOTE}\n\nWhat did we decide earlier?`,
        );

        // Once previous_thread_id is set, owner turns in the bound Dispatcher receive the 1-line pointer.
        yield* sql`
          UPDATE jones_dispatcher_slots
          SET previous_thread_id = ${previousThreadId}, revision = 2
          WHERE slot_id = 'primary'
        `;
        assert.deepStrictEqual(yield* service.readBoundDispatcherSlot, {
          threadId: dispatcherThreadId,
          previousThreadId,
        });
        assert.equal(
          yield* prompt(service, {
            id: MessageId.make("message-with-history"),
            threadId: dispatcherThreadId,
            text: "What did we decide earlier?",
            createdBy: "user",
            creationSource: "web",
          }),
          `${DISPATCHER_ROUTING_NOTE}\n${historyNote}\n\nWhat did we decide earlier?`,
        );
        assert.equal(
          yield* prompt(service, {
            id: MessageId.make("vcp-message-with-history"),
            threadId: dispatcherThreadId,
            text: "check that earlier note",
            createdBy: "user",
            creationSource: "server",
          }),
          `[Jones Code message origin: channel=voice, label="Jarvis"]\n${DISPATCHER_ROUTING_NOTE}\n${DISPATCHER_JARVIS_CHECK_NOTE}\n${historyNote}\n\ncheck that earlier note`,
        );

        // Non-Dispatcher threads and non-owner messages never receive the pointer.
        assert.equal(
          yield* prompt(service, {
            id: MessageId.make("message-other-thread-history"),
            threadId: previousThreadId,
            text: "Follow up directly",
            createdBy: "user",
            creationSource: "web",
          }),
          "Follow up directly",
        );
        assert.equal(
          yield* prompt(service, {
            id: MessageId.make("message-agent-history"),
            threadId: dispatcherThreadId,
            text: "Agent update",
            createdBy: "agent",
            creationSource: "mcp",
          }),
          "Agent update",
        );
        assert.equal(
          yield* prompt(service, {
            id: MessageId.make("message-relayed-history"),
            threadId: dispatcherThreadId,
            senderThreadId: ThreadId.make("thread-worker"),
            text: "Relayed update",
            createdBy: "user",
            creationSource: "mcp",
          }),
          "Relayed update",
        );

        // Defensive guard: a self-referential previous_thread_id is omitted.
        yield* sql`
          UPDATE jones_dispatcher_slots
          SET previous_thread_id = ${dispatcherThreadId}, revision = 3
          WHERE slot_id = 'primary'
        `;
        assert.equal(
          yield* prompt(service, {
            id: MessageId.make("message-self-history"),
            threadId: dispatcherThreadId,
            text: "Check status",
            createdBy: "user",
            creationSource: "web",
          }),
          `${DISPATCHER_ROUTING_NOTE}\n\nCheck status`,
        );
      }),
    ),
  );
});

describe("IngressProvenanceService.channelsForRuns", () => {
  const { dispatch, harness, read, seedThread, send, threadId } = queuedRuns;
  const voice: IngressProvenance = {
    channel: "voice_wake",
    trustTier: "ambient_voice",
    originLabel: "Voice",
  };
  const lineage: ResolvedRunLineage = {
    ...voice,
    rootIngressId: "voice-command",
    provenance: undefined,
    viaTool: null,
  };
  const principal = classifyIngressSession({
    subject: "voice-macbook",
    method: "bearer",
    scopes: [],
  });

  it.live("names the channel lineageForRun finds, for every way a run can start", () =>
    Effect.gen(function* () {
      const provenance = yield* IngressProvenanceService;
      yield* seedThread();
      const clean = yield* send("clean");
      const reached = yield* send("reached");
      yield* provenance.propagate({
        fromRunId: RunId.make("run-voice"),
        from: { ...lineage, channel: "voice_ptt" },
        toThreadId: threadId,
        toRunId: reached.id,
        viaTool: "t3_thread_send",
      });
      yield* provenance.recordQueueIngress({
        commandId: "spoken",
        messageId: MessageId.make("spoken"),
        threadId,
        claimed: voice,
        principal,
      });
      const spoken = yield* send("spoken");
      yield* provenance.seedScheduledTask({
        scheduledTaskId: "task-1",
        from: lineage,
        viaTool: "schedule_task",
      });
      yield* dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send:scheduled"),
        threadId,
        messageId: MessageId.make("scheduled"),
        text: "scheduled",
        attachments: [],
        createdBy: "agent",
        creationSource: "server",
        scheduledTaskId: ScheduledTaskId.make("task-1"),
        dispatchMode: { type: "queue_after_active" },
      });
      const scheduled = (yield* read).runs.find((run) => run.userMessageId === "scheduled");
      assert.isDefined(scheduled);

      const runIds = [clean.id, reached.id, spoken.id, scheduled!.id, RunId.make("run-unknown")];
      const channels = yield* provenance.channelsForRuns(runIds);
      const expected = yield* Effect.forEach(runIds, (runId) =>
        Effect.map(provenance.lineageForRun(threadId, runId), (found) => found?.channel),
      );
      assert.deepEqual(
        runIds.map((runId) => channels.get(runId)),
        expected,
      );
      assert.deepEqual(
        expected.map((channel) => channel !== undefined),
        [false, true, true, true, false],
      );
    }).pipe(Effect.provide(layer.pipe(Layer.provideMerge(harness("run-channels"))))),
  );
});
