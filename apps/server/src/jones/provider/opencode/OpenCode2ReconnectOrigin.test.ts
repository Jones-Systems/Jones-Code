// Upstream's allocator draws ids from SecureRandom.
// Upstream's testkit now returns the adapter; these legacy cases drive one opened session runtime.
import * as Admission from "../StartAdmission.ts";
import * as Launch from "@t3tools/provider-core/server/jones/StartAdmission";
import { makeTurnItem, turnItemUpdatedEvent } from "../../../../testkit/PersistenceFixtures.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  CheckpointId,
  EnvironmentId,
  ProviderTurnId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId, ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  ProviderReplayEntry,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderEventOrigin from "@t3tools/provider-core/server/jones/ProviderEventOrigin";
import * as OpenCode2Adapter from "@t3tools/provider-opencode/server/v2/adapter";
import * as OpenCode2Server from "@t3tools/provider-opencode/server/v2/OpenCode2Server";
import { OPENCODE_PROVIDER } from "@t3tools/provider-opencode/testing";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import {
  OPENCODE2_HTTP_PROTOCOL,
  openCode2ReplayAdapter,
  replayServer,
} from "../../../orchestration-v2/Adapters/OpenCode2Adapter.testkit.ts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  makeProviderReplayGate,
  type ProviderReplayGate,
} from "@t3tools/provider-testing/replayGate";
const layerIdAllocatorWithRandom = IdAllocator.layer.pipe(
  Layer.provide(NodeCrypto.layerSecureRandom),
);

// The adapter retires an event producer only when a reconnect lends a different connection.
// RunExecutionService and ProviderSessionManager revalidate an event's captured producer when
// they dequeue it, so these tests check already-queued events the same way.

const SESSION = "ses_f148ca2deffeJcwCnRQtb0YFNX";
const WORK = "/work/opencode2";
const PROMPT_ID = "msg_0eb735d41001NJee1EvVePJAK5";
const instanceId = ProviderInstanceId.make("opencode");
const threadId = ThreadId.make("thread:opencode2-adapter");
const providerSessionId = ProviderSessionId.make("provider-session:opencode2-adapter");
const bigPickle: ModelSelection = { instanceId, model: "opencode/big-pickle" };
const policy = {
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  cwd: WORK,
};

const out = (type: string, input?: unknown): ProviderReplayEntry => ({
  type: "expect_outbound",
  frame: input === undefined ? { type } : { type, input },
});
const reply = (operation: string, data: unknown): ProviderReplayEntry => ({
  type: "emit_inbound",
  frame: { type: "sdk.response", operation, data },
});
const replyData = (operation: string, data: unknown) => reply(operation, { data });

const modelCatalog = {
  location: { directory: WORK },
  data: [
    {
      id: "big-pickle",
      modelID: "big-pickle",
      providerID: "opencode",
      family: "big-pickle",
      name: "Big Pickle",
      compatibility: { reasoningField: "reasoning_content" },
      package: "@opencode/ai/providers/openai-compatible",
      settings: { apiKey: "public", baseURL: "https://opencode.ai/zen/v1", provider: "opencode" },
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      variants: [],
      time: { released: 1760659200000 },
      cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
      status: "active",
      enabled: true,
      limit: { context: 200000, input: 160000, output: 32000 },
    },
  ],
};
const sessionInfo = {
  id: SESSION,
  title: "Prime check",
  permissions: [
    { action: "*", resource: "*", effect: "allow" },
    { action: "t3-code-*", resource: "*", effect: "deny" },
    { action: "t3-code-c26f2f1fb6fbbcc2_*", resource: "*", effect: "allow" },
  ],
  projectID: "global",
  model: { id: "big-pickle", providerID: "opencode", variant: "default" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1790656601394, updated: 1790656601394 },
  location: { directory: WORK },
};

const browserRule = { action: "browser", resource: "*", effect: "deny" };
const automationRules = ["create", "update", "pause", "resume", "delete"].map((name) => ({
  action: `automation_${name}`,
  resource: "*",
  effect: "deny",
}));

// A turn starts, the event stream ends, and the reconnect backfills the turn's end from history.
const entries: ReadonlyArray<ProviderReplayEntry> = [
  out("event.subscribe"),
  out("model.list", "<any>"),
  reply("model.list", modelCatalog),
  out("session.get", { sessionID: SESSION }),
  replyData("session.get", sessionInfo),
  out("permission.list", { sessionID: SESSION }),
  replyData("permission.list", []),
  out("session.form.list", { sessionID: SESSION }),
  replyData("session.form.list", []),
  out("session.active"),
  replyData("session.active", {}),
  out("session.update", {
    sessionID: SESSION,
    permissions: [
      ...sessionInfo.permissions,
      { action: "t3u-*", resource: "*", effect: "deny" },
      browserRule,
      ...automationRules,
    ],
  }),
  reply("session.update", null),
  out("session.instructions.entry.put", { sessionID: SESSION, key: "t3-code", value: "<any>" }),
  reply("session.instructions.entry.put", null),
  out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
  replyData("session.prompt", {
    id: PROMPT_ID,
    sessionID: SESSION,
    time: { created: 1790656601410 },
    type: "user",
    payload: { text: "hi" },
    delivery: "steer",
  }),
  { type: "runtime_exit", status: "success" },
  out("event.subscribe"),
  out("session.active"),
  replyData("session.active", {}),
  out("message.list", { sessionID: SESSION, order: "desc", limit: "50" }),
  reply("message.list", {
    data: [
      { id: "msg_idle_gap", time: { created: 3 }, type: "idle", outcome: "succeeded" },
      {
        id: "msg_assistant_gap",
        time: { created: 2 },
        type: "assistant",
        agent: "build",
        model: { id: "big-pickle", providerID: "opencode", variant: "default" },
        content: [{ type: "text", text: "Sent while the stream was down." }],
        finish: "stop",
      },
      { id: PROMPT_ID, time: { created: 1 }, text: "hi", type: "user" },
    ],
    cursor: {},
  }),
];

const runAcrossReconnect = (lend: "same" | "replacement" | "expired") =>
  Effect.gen(function* () {
    const server = yield* replayServer(
      {
        provider: OPENCODE_PROVIDER,
        protocol: OPENCODE2_HTTP_PROTOCOL,
        version: "2.0.18",
        scenario: `opencode2-reconnect-origin-${lend}`,
        entries,
      },
      lend === "expired" ? {} : { processExit: Effect.never },
    );
    let sessionBorrows = 0;
    let opening = true;
    const launches: Array<{ allowed: boolean; entry: boolean }> = [];
    // Probe the same pre-spawn check as a managed launch. Record a refusal
    // without cutting off the replay before its history response is consumed.
    const launch = Effect.gen(function* () {
      const entry = yield* Launch.CurrentEntry;
      const result = yield* Effect.result(Launch.beforeNativeStart);
      launches.push({ allowed: result._tag === "Success", entry: entry !== undefined });
    });
    // A replacement lends a distinct connection on reconnect, as a restarted server does.
    const lending = OpenCode2Server.OpenCode2Server.of({
      forget: server.forget,
      isRunning: server.isRunning,
      closeIdle: Effect.void,
      connections: server.connections,
      withConnection: (use, hooks, kind) =>
        lend === "expired" && kind === "session"
          ? launch.pipe(Effect.andThen(server.withConnection(use, hooks, kind)))
          : server.withConnection(
              (connection) =>
                use(
                  kind === "session" && sessionBorrows++ > 0 && lend === "replacement"
                    ? { ...connection }
                    : connection,
                ),
              hooks,
              kind,
            ),
    });
    const adapter = yield* OpenCode2Adapter.make(instanceId).pipe(
      Effect.provideService(OpenCode2Server.OpenCode2Server, lending),
    );
    const runtime = yield* adapter
      .openSession({
        threadId,
        providerSessionId,
        modelSelection: bigPickle,
        runtimePolicy: policy,
      })
      .pipe(
        Effect.provideService(Launch.CurrentEntry, (check) => check),
        Effect.provideService(
          Launch.CurrentRevalidation,
          Effect.suspend(() =>
            opening
              ? Effect.void
              : Effect.fail(
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: OPENCODE_PROVIDER,
                    detail: "Opening attempt expired",
                  }),
                ),
          ),
        ),
      );
    opening = false;
    const now = yield* DateTime.now;
    const thread = yield* runtime.resumeThread({
      providerThread: {
        id: ProviderThreadId.make("provider-thread:opencode2-adapter"),
        driver: OPENCODE_PROVIDER,
        providerInstanceId: instanceId,
        providerSessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: { driver: OPENCODE_PROVIDER, nativeId: SESSION, strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
      threadId,
      modelSelection: bigPickle,
      runtimePolicy: policy,
    });
    const events = yield* runtime.events.pipe(
      Stream.takeUntil((event) => event.type === "turn.terminal"),
      Stream.runCollect,
      Effect.forkScoped,
    );
    yield* runtime.startTurn({
      appThread: {
        title: "Prime check",
        lineage: { parentThreadId: null },
      } as OrchestrationV2AppThread,
      threadId,
      runId: RunId.make("run:opencode2-adapter"),
      runOrdinal: 1,
      providerTurnOrdinal: 1,
      attemptId: RunAttemptId.make("attempt:opencode2-adapter"),
      rootNodeId: NodeId.make("node:opencode2-adapter"),
      providerThread: thread,
      message: {
        messageId: MessageId.make("message:opencode2-adapter"),
        text: "hi",
        attachments: [],
        createdBy: "user" as const,
        creationSource: "web" as const,
        scheduledTaskId: undefined,
        senderThreadId: undefined,
      },
      modelSelection: bigPickle,
      runtimePolicy: policy,
    });
    const collected = yield* Fiber.join(events);
    assert.deepInclude(collected.at(-1), {
      type: "turn.terminal",
      status: "completed",
      threadDisposition: "reusable",
    });

    // Group queued events by the producer that captured them, in emission order.
    const producers: Array<object> = [];
    const byProducer = new Map<object, Array<ProviderAdapter.ProviderAdapterEvent>>();
    for (const event of collected) {
      const token = ProviderEventOrigin.readProviderEventOrigin(event)?.producer.token;
      assert.isDefined(token);
      if (!byProducer.has(token!)) {
        producers.push(token!);
        byProducer.set(token!, []);
      }
      byProducer.get(token!)!.push(event);
    }
    assert.lengthOf(producers, 2, "the reconnect starts a second producer");
    const deliverable = (batch: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>) =>
      Effect.forEach(batch, (event) =>
        ProviderEventOrigin.revalidateProviderEventOrigin(event, runtime).pipe(
          Effect.exit,
          Effect.map(Exit.isSuccess),
        ),
      );
    return {
      launches,
      beforeReconnect: yield* deliverable(byProducer.get(producers[0]!)!),
      afterReconnect: yield* deliverable(byProducer.get(producers[1]!)!),
    };
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        TestProviderHost.layer().pipe(
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
        layerIdAllocatorWithRandom,
        McpProviderSessions.layer,
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  );

describe("OpenCode 2 event origin across an event stream reconnect", () => {
  it.effect("replaces an exited server after the opening attempt expires", () =>
    Effect.gen(function* () {
      const { launches } = yield* runAcrossReconnect("expired");
      assert.deepEqual(launches, [
        { allowed: true, entry: true },
        { allowed: true, entry: false },
      ]);
    }),
  );

  it.effect("keeps events queued before a reconnect to the same server deliverable", () =>
    Effect.gen(function* () {
      const { beforeReconnect, afterReconnect } = yield* runAcrossReconnect("same");
      assert.isNotEmpty(beforeReconnect);
      assert.isTrue(beforeReconnect.every(Boolean));
      assert.isTrue(afterReconnect.every(Boolean));
    }),
  );

  it.effect("rejects events queued before a reconnect that lends a different connection", () =>
    Effect.gen(function* () {
      const { beforeReconnect, afterReconnect } = yield* runAcrossReconnect("replacement");
      assert.isNotEmpty(beforeReconnect);
      assert.isTrue(beforeReconnect.every((deliverable) => !deliverable));
      assert.isTrue(afterReconnect.every(Boolean));
    }),
  );
});

// Jones coverage from the Jones version of orchestration-v2/Adapters/OpenCode2Adapter.test.ts. Upstream moved that
// suite to AdapterHarness in 597f909ce78f; the cases here assert Jones behavior on the legacy
// session-runtime harness.
describe("OpenCode2 adapter legacy session runtime", () => {
  const openCode2ReplayRuntime = (
    entries: Parameters<typeof openCode2ReplayAdapter>[0],
    options?: Parameters<typeof openCode2ReplayAdapter>[1],
  ) =>
    openCode2ReplayAdapter(entries, options).pipe(
      Effect.flatMap((adapter) =>
        adapter.openSession({
          threadId: ThreadId.make("thread:opencode2-adapter"),
          providerSessionId: ProviderSessionId.make("provider-session:opencode2-adapter"),
          modelSelection: {
            instanceId: ProviderInstanceId.make("opencode"),
            model: "opencode/big-pickle",
          },
          runtimePolicy: {
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: "/work/opencode2",
          },
        }),
      ),
    );

  const SESSION = "ses_f148ca2deffeJcwCnRQtb0YFNX";
  const WORK = "/work/opencode2";
  const instanceId = ProviderInstanceId.make("opencode");
  const threadId = ThreadId.make("thread:opencode2-adapter");

  const out = (type: string, input?: unknown): ProviderReplayEntry => ({
    type: "expect_outbound",
    frame: input === undefined ? { type } : { type, input },
  });
  const reply = (operation: string, data: unknown): ProviderReplayEntry => ({
    type: "emit_inbound",
    frame: { type: "sdk.response", operation, data },
  });
  const replyData = (operation: string, data: unknown) => reply(operation, { data });
  const event = (
    type: string,
    data: Record<string, unknown>,
    label?: string,
    version = 1,
  ): ProviderReplayEntry => ({
    type: "emit_inbound",
    frame: {
      type: "sdk.event",
      event: {
        id: `evt_${type.replaceAll(".", "")}0000`,
        created: 1,
        type,
        ...(type.startsWith("rpc.") ? { location: { directory: WORK } } : {}),
        data,
        durable: { ...durable.durable, version },
      },
    },
    ...(label === undefined ? {} : { label }),
  });
  const durable = { durable: { aggregateID: SESSION, seq: 1, version: 1 } };

  const externalMcpRules = [
    { action: "t3-code-*", resource: "*", effect: "deny" },
    { action: "t3-code-c26f2f1fb6fbbcc2_*", resource: "*", effect: "allow" },
    { action: "t3u-*", resource: "*", effect: "deny" },
  ];
  const mcpRules = [...externalMcpRules, browserRule, ...automationRules];
  const externalT3Rules = [{ action: "*", resource: "*", effect: "allow" }, ...externalMcpRules];
  const t3Rules = [{ action: "*", resource: "*", effect: "allow" }, ...mcpRules];
  const TITLE = "Prime check";
  const sessionInfo = (overrides: Record<string, unknown> = {}) => ({
    id: SESSION,
    title: TITLE,
    permissions: t3Rules,
    projectID: "global",
    model: { id: "big-pickle", providerID: "opencode", variant: "default" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1790656601394, updated: 1790656601394 },
    location: { directory: WORK },
    ...overrides,
  });
  const bigPickleEntry = {
    id: "big-pickle",
    modelID: "big-pickle",
    providerID: "opencode",
    family: "big-pickle",
    name: "Big Pickle",
    compatibility: { reasoningField: "reasoning_content" },
    package: "@opencode/ai/providers/openai-compatible",
    settings: { apiKey: "public", baseURL: "https://opencode.ai/zen/v1", provider: "opencode" },
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    variants: [],
    time: { released: 1760659200000 },
    cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
    status: "active",
    enabled: true,
    limit: { context: 200000, input: 160000, output: 32000 },
  };
  const modelCatalog = {
    location: { directory: WORK },
    data: [
      bigPickleEntry,
      {
        ...bigPickleEntry,
        id: "deepseek/deepseek-v4-flash",
        providerID: "openrouter",
        modelID: "deepseek/deepseek-v4-flash",
      },
    ],
  };

  const PROMPT_ID = "msg_0eb735d41001NJee1EvVePJAK5";
  const promptAccepted = replyData("session.prompt", {
    id: PROMPT_ID,
    sessionID: SESSION,
    time: { created: 1790656601410 },
    type: "user",
    payload: { text: "hi" },
    delivery: "steer",
  });

  const messageGet = (
    messageID: string,
    found: Record<string, unknown> | "missing" = { text: "prompt", type: "user" },
  ): ReadonlyArray<ProviderReplayEntry> => [
    out("session.message.get", { sessionID: SESSION, messageID }),
    found === "missing"
      ? reply("session.message.get", {
          status: 404,
          body: {
            _tag: "MessageNotFoundError",
            sessionID: SESSION,
            messageID,
            message: `Message not found: ${messageID}`,
          },
        })
      : replyData("session.message.get", { id: messageID, time: { created: 1 }, ...found }),
  ];
  const _newestUserMessage = (messageID: string | null): ReadonlyArray<ProviderReplayEntry> => [
    out("message.list", { sessionID: SESSION, type: "user", order: "desc", limit: "1" }),
    reply("message.list", {
      data:
        messageID === null
          ? []
          : [{ id: messageID, time: { created: 1 }, text: "kept", type: "user" }],
      cursor: {},
    }),
  ];

  const emptyShellInventory: ReadonlyArray<ProviderReplayEntry> = [
    out("shell.list", "<any>"),
    reply("shell.list", { location: { directory: WORK }, data: [] }),
  ];

  const noOpenRequests: ReadonlyArray<ProviderReplayEntry> = [
    out("permission.list", { sessionID: SESSION }),
    replyData("permission.list", []),
    out("session.form.list", { sessionID: SESSION }),
    replyData("session.form.list", []),
  ];

  const withInstructions = (
    entries: ReadonlyArray<ProviderReplayEntry>,
  ): ReadonlyArray<ProviderReplayEntry> => {
    const first = entries.findIndex(
      (entry) =>
        entry.type === "expect_outbound" &&
        typeof entry.frame === "object" &&
        entry.frame !== null &&
        "type" in entry.frame &&
        [
          "session.prompt",
          "session.command",
          "session.compact",
          "command.list",
          "skill.list",
          "rpc.call",
        ].includes(String(entry.frame.type)),
    );
    const after = entries.findIndex(
      (entry, index) =>
        index < first &&
        entry.type === "emit_inbound" &&
        typeof entry.frame === "object" &&
        entry.frame !== null &&
        "operation" in entry.frame &&
        entry.frame.operation === "mcp.add",
    );
    const at = after < 0 ? first : after + 1;
    return first < 0
      ? entries
      : [
          ...entries.slice(0, at),
          out("session.instructions.entry.put", {
            sessionID: SESSION,
            key: "t3-code",
            value: "<any>",
          }),
          reply("session.instructions.entry.put", null),
          ...entries.slice(at),
        ];
  };

  const _openCode2ReplayRuntimeWithInstructions = (
    entries: ReadonlyArray<ProviderReplayEntry>,
    options?: { readonly external?: boolean },
  ) => openCode2ReplayRuntime(withInstructions(entries), options);

  const opening: ReadonlyArray<ProviderReplayEntry> = [
    out("event.subscribe"),
    out("model.list", "<any>"),
    reply("model.list", modelCatalog),
  ];
  const _directoryModels = (directory: string): ReadonlyArray<ProviderReplayEntry> => [
    out("model.list", { "location[directory]": directory }),
    reply("model.list", { ...modelCatalog, location: { directory } }),
  ];

  const bigPickle: ModelSelection = { instanceId, model: "opencode/big-pickle" };
  const policy = (runtimeMode: "full-access" | "approval-required" = "full-access") => ({
    runtimeMode,
    interactionMode: "default" as const,
    cwd: WORK,
  });

  const providerThread = (now: DateTime.Utc): OrchestrationV2ProviderThread => ({
    id: ProviderThreadId.make("provider-thread:opencode2-adapter"),
    driver: OPENCODE_PROVIDER,
    providerInstanceId: instanceId,
    providerSessionId: ProviderSessionId.make("provider-session:opencode2-adapter"),
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: { driver: OPENCODE_PROVIDER, nativeId: SESSION, strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  });

  const turnInput = (
    thread: OrchestrationV2ProviderThread,
    modelSelection: ModelSelection = bigPickle,
    runtimeMode: "full-access" | "approval-required" = "full-access",
  ) => ({
    appThread: {
      title: TITLE,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    } as OrchestrationV2AppThread,
    threadId,
    runId: RunId.make("run:opencode2-adapter"),
    runOrdinal: 1,
    providerTurnOrdinal: 1,
    attemptId: RunAttemptId.make("attempt:opencode2-adapter"),
    rootNodeId: NodeId.make("node:opencode2-adapter"),
    providerThread: thread,
    message: {
      messageId: MessageId.make("message:opencode2-adapter"),
      text: "hi",
      attachments: [],
      createdBy: "user" as const,
      creationSource: "web" as const,
      scheduledTaskId: undefined,
      senderThreadId: undefined,
    },
    modelSelection,
    runtimePolicy: policy(runtimeMode),
  });

  const buildPaths = [
    {
      action: "external_directory",
      resource: "/home/.local/share/opencode/tool-output/*",
      effect: "allow",
    },
  ];
  const agentList = {
    location: { directory: WORK },
    data: [
      {
        id: "build",
        name: "Build",
        request: { settings: {}, headers: {}, body: {} },
        description: "The default agent.",
        mode: "primary",
        hidden: false,
        permissions: [{ action: "*", resource: "*", effect: "allow" }, ...buildPaths],
      },
    ],
  };
  const supervisedRules = [
    { action: "shell", resource: "*", effect: "ask" },
    { action: "edit", resource: "*", effect: "ask" },
    { action: "external_directory", resource: "*", effect: "ask" },
    ...buildPaths,
    ...mcpRules,
  ];

  const shellAsk = {
    data: {
      id: "per_0eb7c4d7e001Pyt8o50Vi4KrOO",
      sessionID: SESSION,
      action: "shell",
      resources: ["echo FIRST"],
      save: ["echo *"],
      source: { type: "tool", messageID: "msg_0eb7c4330001dYFQKuTpfD780v", id: "call_1" },
    },
  };
  const _shellAskEvent = event("permission.asked", shellAsk.data);
  const _colorForm = {
    id: "frm_0eb79ab35001fkvFECSh3wYNVD",
    sessionID: SESSION,
    title: "Questions",
    metadata: { kind: "question" },
    fields: [
      {
        key: "q0",
        title: "Color preference",
        description: "Which color do you prefer?",
        type: "string",
        options: [{ value: "Red", label: "Red" }],
        custom: true,
      },
    ],
  };

  const resumed = (
    entries: ReadonlyArray<ProviderReplayEntry>,
    options?: {
      readonly version?: "2.2.1" | "2.2.5" | "2.2.6";
      readonly shellRecovery?: ReadonlyArray<ProviderReplayEntry>;
      readonly lastRunOrdinal?: number;
      readonly pendingBackgroundTasks?: OrchestrationV2ProviderThread["pendingBackgroundTasks"];
      readonly goal?: OrchestrationV2ProviderThread["goal"];
      readonly contextUsage?: OrchestrationV2ProviderThread["contextUsage"];
      readonly external?: boolean;
      readonly supervised?: boolean;
      readonly processExit?: Effect.Effect<void>;
      readonly beforeResponse?: (path: string) => Effect.Effect<void>;
      readonly borrowers?: { current: number };
      readonly replayGate?: ProviderReplayGate;
      readonly attachmentsDir?: string;
      readonly resolveExtractedTextPath?: (path: string) => Effect.Effect<string | undefined>;
      readonly fileSystem?: FileSystem.FileSystem;
      readonly onPrompt?: (input: unknown) => void;
    },
  ) =>
    Effect.gen(function* () {
      const runtime = yield* openCode2ReplayRuntime(
        [
          ...opening,
          out("session.get", { sessionID: SESSION }),
          replyData("session.get", sessionInfo()),
          ...noOpenRequests,
          ...(options?.external ? [] : [out("session.active"), replyData("session.active", {})]),
          ...(options?.version === "2.2.5" || options?.version === "2.2.6"
            ? [out("rpc.call", "<any>"), reply("rpc.call", { output: null })]
            : []),
          ...(options?.shellRecovery ??
            (options?.version === undefined
              ? []
              : [
                  ...(options.version === "2.2.6"
                    ? [out("job.list", { kind: "shell" }), reply("job.list", { data: [] })]
                    : emptyShellInventory),
                ])),
          ...withInstructions([
            ...(options?.supervised === true
              ? [
                  out("agent.list", "<any>"),
                  reply("agent.list", agentList),
                  out("session.update", { sessionID: SESSION, permissions: supervisedRules }),
                  reply("session.update", null),
                ]
              : []),
            ...entries,
          ]),
        ],
        {
          ...(options?.version === undefined ? {} : { version: options.version }),
          ...(options?.borrowers === undefined ? {} : { borrowers: options.borrowers }),
          ...(options?.fileSystem === undefined ? {} : { fileSystem: options.fileSystem }),
          ...(options?.onPrompt === undefined ? {} : { onPrompt: options.onPrompt }),
          ...(options?.external === undefined ? {} : { external: options.external }),
          ...(options?.processExit === undefined ? {} : { processExit: options.processExit }),
          ...(options?.beforeResponse === undefined
            ? {}
            : { beforeResponse: options.beforeResponse }),
          ...(options?.replayGate === undefined ? {} : { replayGate: options.replayGate }),
          ...(options?.attachmentsDir === undefined
            ? {}
            : { attachmentsDir: options.attachmentsDir }),
          ...(options?.resolveExtractedTextPath === undefined
            ? {}
            : { resolveExtractedTextPath: options.resolveExtractedTextPath }),
        },
      );
      const thread = yield* runtime.resumeThread({
        providerThread: {
          ...providerThread(yield* DateTime.now),
          ...(options?.lastRunOrdinal === undefined
            ? {}
            : { lastRunOrdinal: options.lastRunOrdinal }),
          ...(options?.goal === undefined ? {} : { goal: options.goal }),
          ...(options?.contextUsage === undefined ? {} : { contextUsage: options.contextUsage }),
          ...(options?.pendingBackgroundTasks === undefined
            ? {}
            : { pendingBackgroundTasks: options.pendingBackgroundTasks }),
        },
        threadId,
        modelSelection: bigPickle,
        runtimePolicy: policy(options?.supervised === true ? "approval-required" : "full-access"),
      });
      return { runtime, thread };
    });

  const _requestOf = (runtime: ProviderAdapter.ProviderAdapterSessionRuntime) =>
    runtime.events.pipe(
      Stream.filter(
        (
          event,
        ): event is Extract<
          ProviderAdapter.ProviderAdapterEvent,
          { type: "runtime_request.updated" }
        > => event.type === "runtime_request.updated",
      ),
      Stream.map((event) => event.runtimeRequest),
      Stream.runHead,
      Effect.map(Option.getOrUndefined),
    );

  const terminalOf = (runtime: ProviderAdapter.ProviderAdapterSessionRuntime) =>
    runtime.events.pipe(
      Stream.filter(
        (
          event,
        ): event is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }> =>
          event.type === "turn.terminal",
      ),
      Stream.runHead,
      Effect.map(Option.getOrUndefined),
    );

  const _history = {
    data: [
      {
        id: "msg_0eb732081001RntUJfRtTXOAjd",
        time: { created: 1790656585885 },
        text: "Think carefully step by step about whether 391 is prime, showing your reasoning, then answer in one short sentence.",
        type: "user",
      },
      {
        id: "msg_0eb7320a9001vve3OV5uNi2HRT",
        time: { created: 1790656585925, streamed: 1790656590719, completed: 1790656590736 },
        type: "assistant",
        agent: "build",
        model: { id: "space-bunny-free", providerID: "opencode", variant: "high" },
        content: [
          { type: "reasoning", text: "Check divisibility up to sqrt(391)." },
          { type: "text", text: "391 is not prime: it's the product 17 × 23." },
        ],
        finish: "stop",
        cost: 0,
        tokens: { input: 8701, output: 113, reasoning: 147, cache: { read: 489, write: 0 } },
      },
      {
        id: "msg_0eb733399001NhwTrB32UU6d6H",
        time: { created: 1790656590745 },
        type: "idle",
        outcome: "succeeded",
      },
    ],
    cursor: {},
  };

  const _nativeGoal = (status: "active" | "paused" | "complete") => ({
    id: "goal-1",
    objective: "Write proof.txt",
    status,
    rounds: 2,
    maxRounds: 100,
    boot: "boot-1",
    updatedAt: 1,
    reason: "Checked proof.txt",
  });

  it.layer(Layer.merge(McpProviderSessions.layer, NodeCrypto.layer))("OpenCode2 adapter", (it) => {
    it.effect(
      "proves a resume was unapplied only when session.get reports the exact session missing",
      () =>
        Effect.gen(function* () {
          const source = providerThread(yield* DateTime.now);
          for (const missingSessionId of ["ses_other", SESSION]) {
            const runtime = yield* openCode2ReplayRuntime([
              ...opening,
              out("session.get", { sessionID: SESSION }),
              reply("session.get", {
                status: 404,
                body: {
                  _tag: "SessionNotFoundError",
                  sessionID: missingSessionId,
                  message: "Session not found",
                },
              }),
            ]);
            const error = yield* runtime.resumeThread({ providerThread: source }).pipe(Effect.flip);
            assert.strictEqual(error._tag, "ProviderAdapterResumeThreadError");
            assert.strictEqual(
              ProviderAdapter.isUnappliedSourceResume(error, source),
              missingSessionId === SESSION,
            );
          }
        }),
    );

    // OpenCode types an empty balance as provider.quota too, but answers it with
    // HTTP 402 and it never resets. Usage windows and budgets arrive as 429.

    // regression: #29289 Claude weekly limits through claude-agent lost their usage-limit reset

    it.effect("keeps a turn running through a start event this build cannot decode", () =>
      Effect.gen(function* () {
        const { runtime, thread } = yield* resumed([
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          {
            type: "emit_inbound",
            frame: {
              type: "sdk.event",
              event: {
                id: "evt_executionstartedx",
                created: 1,
                type: "session.execution.started",
                data: { sessionID: SESSION },
                durable: "not-an-envelope",
              },
            },
          },
          event("session.text.started", {
            sessionID: SESSION,
            assistantMessageID: "msg_0eb735d5b001oAFVeY5jz3WD4Z",
            ordinal: 0,
          }),
          event("session.text.ended", {
            sessionID: SESSION,
            assistantMessageID: "msg_0eb735d5b001oAFVeY5jz3WD4Z",
            ordinal: 0,
            text: "DONE",
          }),
          event("session.execution.succeeded", { sessionID: SESSION }),
        ]);
        const collected = yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* runtime.startTurn(turnInput(thread));
        const seen = yield* Fiber.join(collected);
        const terminals = seen.filter((event) => event.type === "turn.terminal");
        assert.equal(terminals[0]?.evidenceKind, "provider_result");
        assert.equal(terminals[0]?.providerTurn?.id, terminals[0]?.providerTurnId);
        assert.equal(terminals[0]?.providerTurn?.status, "completed");
        assert.isNotNull(terminals[0]?.providerTurn?.completedAt);
        assert.deepEqual(
          terminals.map((event) => event.type === "turn.terminal" && event.status),
          ["completed"],
        );
        assert.isTrue(
          seen.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "assistant_message" &&
              event.turnItem.text === "DONE",
          ),
        );
      }),
    );

    it.effect("honors Stop after OpenCode 2 publishes the turn", () =>
      Effect.gen(function* () {
        const prompts: unknown[] = [];
        const { runtime, thread } = yield* resumed(
          [
            out("session.instructions.entry.put", {
              sessionID: SESSION,
              key: "t3-code",
              value: "<any>",
            }),
            reply("session.instructions.entry.put", null),
            out("session.get", { sessionID: SESSION }),
            replyData("session.get", sessionInfo()),
            out("session.switchModel", "<any>"),
            reply("session.switchModel", null),
            out("session.prompt", { sessionID: SESSION, text: "hi" }),
            promptAccepted,
            event("session.execution.started", { sessionID: SESSION }),
            event("session.execution.succeeded", { sessionID: SESSION }),
          ],
          { onPrompt: (input) => prompts.push(input) },
        );
        const result = yield* runtime.startTurn(turnInput(thread)).pipe(
          Effect.provideService(Admission.CurrentPromptStop, () => Effect.succeed(true)),
          Effect.result,
        );
        assert.isEmpty(prompts);
        assert.equal(result._tag, "Success");
        assert.include(yield* terminalOf(runtime), {
          status: "interrupted",
          evidenceKind: "local_failure",
          promptDropped: true,
        });
        const resumedThread = yield* runtime.resumeThread({
          providerThread: thread,
          threadId,
          modelSelection: bigPickle,
          runtimePolicy: policy(),
        });
        assert.equal(resumedThread.nativeThreadRef?.nativeId, SESSION);
        yield* runtime.startTurn({
          ...secondTurn(resumedThread),
          modelSelection: { instanceId, model: "openrouter/deepseek/deepseek-v4-flash" },
        });
        assert.equal((yield* terminalOf(runtime))?.status, "completed");
        assert.lengthOf(prompts, 1);
      }),
    );
    it.effect("honors a Stop scheduled before the OpenCode 2 command worker runs", () =>
      Effect.gen(function* () {
        let stopped = false;
        const reads: boolean[] = [];
        const { runtime, thread } = yield* resumed(
          [
            out("command.list", "<any>"),
            reply("command.list", { location: { directory: WORK }, data: [{ name: "noop" }] }),
            out("message.list", { sessionID: SESSION, order: "desc", limit: "1" }),
            reply("message.list", { data: [], cursor: {} }),
          ],
          {
            beforeResponse: (path) =>
              path.endsWith("/message")
                ? Effect.sync(() => {
                    stopped = true;
                  }).pipe(Effect.forkChild, Effect.asVoid)
                : Effect.void,
          },
        );
        const input = turnInput(thread);
        yield* runtime.startTurn({ ...input, message: { ...input.message, text: "/noop" } }).pipe(
          Effect.provideService(Admission.CurrentPromptStop, () =>
            Effect.sync(() => {
              reads.push(stopped);
              return stopped;
            }),
          ),
        );
        assert.deepEqual(reads, [true]);
        assert.include(yield* terminalOf(runtime), {
          status: "interrupted",
          promptDropped: true,
          threadDisposition: "reusable",
        });
      }),
    );

    it.effect("does not report a failed Stop lookup as an interruption", () =>
      Effect.gen(function* () {
        const { runtime, thread } = yield* resumed([
          out("session.instructions.entry.put", {
            sessionID: SESSION,
            key: "t3-code",
            value: "<any>",
          }),
          reply("session.instructions.entry.put", null),
        ]);
        const error = yield* runtime.startTurn(turnInput(thread)).pipe(
          Effect.provideService(Admission.CurrentPromptStop, () =>
            Effect.fail(
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver: OPENCODE_PROVIDER,
                detail: "Lookup failed",
              }),
            ),
          ),
          Effect.flip,
        );
        assert.include(error, { refusedBeforePrompt: true });
        assert.include(yield* terminalOf(runtime), { status: "failed", promptDropped: true });
      }),
    );

    it.effect("refuses OpenCode 2 entry if Stop commits during the last prompt read", () =>
      Effect.gen(function* () {
        const prompts: unknown[] = [];
        const { runtime, thread } = yield* resumed(
          [
            out("session.instructions.entry.put", {
              sessionID: SESSION,
              key: "t3-code",
              value: "<any>",
            }),
            reply("session.instructions.entry.put", null),
          ],
          { onPrompt: (input) => prompts.push(input) },
        );
        const input = turnInput(thread);
        const starts = Admission.makeClaudeStarts();
        const writes: Array<(commit: boolean) => void> = [];
        const now = yield* DateTime.now;
        const result = yield* runtime.startTurn(input).pipe(
          Admission.withProviderStart(
            starts,
            { threadId, id: input.runId },
            input.attemptId,
            () =>
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver: OPENCODE_PROVIDER,
                detail: "Start stopped",
              }),
          ),
          Effect.provideService(Admission.CurrentPromptStop, (id) =>
            Effect.gen(function* () {
              if (writes.length > 0) return true;
              const stop = makeTurnItem(threadId, TurnItemId.make("stop"), now, {
                type: "run_interrupt_request",
                message: "Stopped by user",
                runId: input.runId,
                providerTurnId: id,
              });
              yield* starts.stage(
                [{ sequence: 1, commandId: null, event: turnItemUpdatedEvent("stop", stop) }],
                [],
              );
              for (const publish of writes) publish(true);
              return false;
            }),
          ),
          Effect.provideService(Admission.ClaudeStopWrites, writes),
          Effect.result,
        );
        assert.lengthOf(writes, 1);
        assert.isEmpty(prompts);
        assert.equal(result._tag, "Success");
        assert.include(yield* terminalOf(runtime), {
          status: "interrupted",
          evidenceKind: "local_failure",
          promptDropped: true,
        });
      }),
    );
    it.effect("honors Stop before OpenCode 2 creates a session", () =>
      Effect.gen(function* () {
        const runtime = yield* openCode2ReplayRuntime([
          ...opening,
          out("session.create", "<any>"),
          replyData("session.create", sessionInfo()),
        ]);
        const result = yield* runtime
          .ensureThread({ threadId, modelSelection: bigPickle, runtimePolicy: policy() })
          .pipe(
            Effect.provideService(
              Admission.CurrentRevalidation,
              Effect.fail(
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: OPENCODE_PROVIDER,
                  detail: "Start stopped",
                }),
              ),
            ),
            Effect.exit,
          );
        assert.isTrue(Exit.isFailure(result));
        if (Exit.isFailure(result)) assert.include(Cause.pretty(result.cause), "Start stopped");
        const next = yield* runtime.ensureThread({
          threadId,
          modelSelection: bigPickle,
          runtimePolicy: policy(),
        });
        assert.equal(next.nativeThreadRef?.nativeId, SESSION);
      }),
    );

    it.effect("sends nothing for a turn stopped while extracting document text", () =>
      Effect.gen(function* () {
        const resolving = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const prompts: Array<unknown> = [];
        const { runtime, thread } = yield* resumed(
          [
            out("session.instructions.entry.put", {
              sessionID: SESSION,
              key: "t3-code",
              value: "<any>",
            }),
            reply("session.instructions.entry.put", null),
            out("session.interrupt", { sessionID: SESSION }),
            reply("session.interrupt", { interrupted: false }),
          ],
          {
            attachmentsDir: "/attachments",
            onPrompt: (input) => prompts.push(input),
            resolveExtractedTextPath: () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(resolving, undefined);
                yield* Deferred.await(release);
                return undefined;
              }),
          },
        );
        const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
        const started = yield* runtime
          .startTurn({
            ...turnInput(thread),
            message: {
              ...turnInput(thread).message,
              attachments: [
                ChatFileAttachment.make({
                  type: "file",
                  id: ChatAttachmentId.make(
                    "thread-opencode2-adapter-12345678-1234-1234-1234-123456789abc",
                  ),
                  name: "report.rtf",
                  mimeType: "application/rtf",
                  sizeBytes: 4,
                }),
              ],
            },
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(resolving);
        yield* runtime.interruptTurn({
          providerThread: thread,
          providerTurnId: yield* providerTurnId,
        });
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(started);
        assert.include(yield* Fiber.join(terminal), { status: "interrupted", promptDropped: true });
        assert.lengthOf(prompts, 0);
      }),
    );

    it.effect("rechecks recovered checkout after extracting document text", () =>
      Effect.gen(function* () {
        let checkoutChanged = false;
        const prompts: Array<unknown> = [];
        const { runtime, thread } = yield* resumed(
          [
            out("session.instructions.entry.put", {
              sessionID: SESSION,
              key: "t3-code",
              value: "<any>",
            }),
            reply("session.instructions.entry.put", null),
          ],
          {
            attachmentsDir: "/attachments",
            onPrompt: (input) => prompts.push(input),
            resolveExtractedTextPath: () =>
              Effect.sync(() => {
                checkoutChanged = true;
                return undefined;
              }),
          },
        );
        const input = turnInput(thread);
        const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
        const result = yield* runtime
          .startTurn({
            ...input,
            revalidateStartAdmission: Effect.suspend(() =>
              checkoutChanged
                ? Effect.fail(
                    new ProviderAdapter.ProviderAdapterProtocolError({
                      driver: OPENCODE_PROVIDER,
                      detail: "The checkout no longer matches the original start.",
                    }),
                  )
                : Effect.void,
            ),
            message: {
              ...input.message,
              attachments: [
                ChatFileAttachment.make({
                  type: "file",
                  id: ChatAttachmentId.make(
                    "thread-opencode2-adapter-12345678-1234-1234-1234-123456789abc",
                  ),
                  name: "report.rtf",
                  mimeType: "application/rtf",
                  sizeBytes: 4,
                }),
              ],
            },
          })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(result));
        if (Exit.isFailure(result)) {
          assert.include(
            Cause.pretty(result.cause),
            "The checkout no longer matches the original start",
          );
        }
        assert.include(yield* Fiber.join(terminal), { status: "failed", promptDropped: true });
        assert.isTrue(checkoutChanged);
        assert.isEmpty(prompts);
      }),
    );

    const childCreated = (child: string) => ({
      sessionID: child,
      slug: "proud-canyon",
      version: "2.0.18",
      projectID: "global",
      parentID: SESSION,
      location: { directory: WORK },
      subpath: "",
      title: "Sleep",
      agent: "general",
      model: { id: "big-pickle", providerID: "opencode", variant: "default" },
    });
    const backgroundLaunch = (child: string): ReadonlyArray<ProviderReplayEntry> => {
      const call = "call-background";
      const tool = { sessionID: SESSION, assistantMessageID: "msg_assistant", id: call };
      return [
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        promptAccepted,
        event("session.execution.started", { sessionID: SESSION }),
        event("session.tool.input.started", { ...tool, name: "subagent" }),
        event("session.tool.called", {
          ...tool,
          name: "subagent",
          input: { description: "Sleep", prompt: "sleep", background: true },
          executed: false,
        }),
        event("session.created", childCreated(child)),
        event("session.tool.progress", {
          ...tool,
          metadata: { sessionID: child, status: "running" },
        }),
      ];
    };
    const withLineage = (thread: OrchestrationV2ProviderThread) => ({
      ...turnInput(thread),
      appThread: {
        id: threadId,
        title: TITLE,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      } as OrchestrationV2AppThread,
    });
    const _continuationTurn = (
      thread: OrchestrationV2ProviderThread,
      offer: ProviderContinuationRequests.ProviderContinuationRequest,
      suffix = "wake",
    ) => ({
      ...withLineage(thread),
      runId: RunId.make(`run:opencode2-adapter:${suffix}`),
      runOrdinal: 2,
      providerTurnOrdinal: 2,
      attemptId: RunAttemptId.make(`attempt:opencode2-adapter:${suffix}`),
      message: {
        ...turnInput(thread).message,
        messageId: offer.messageId!,
        text: offer.detail ?? "",
        createdBy: "agent" as const,
        creationSource: "provider" as const,
      },
    });
    const CHILD = "ses_f1485c529ffea4URrYruwEg0Ja";
    const _watchBackgroundTurn = (runtime: ProviderAdapter.ProviderAdapterSessionRuntime) =>
      Effect.gen(function* () {
        const attached = yield* Deferred.make<void>();
        const terminal = yield* runtime.events.pipe(
          Stream.tap((event) =>
            event.type === "subagent.updated" && event.subagent.childThreadId !== null
              ? Deferred.succeed(attached, undefined)
              : Effect.void,
          ),
          Stream.filter(
            (
              event,
            ): event is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }> =>
              event.type === "turn.terminal",
          ),
          Stream.runHead,
          Effect.map(Option.getOrUndefined),
          Effect.forkScoped,
        );
        return { attached: Deferred.await(attached), terminal: Fiber.join(terminal) };
      });

    const returnedRunning = (id: string): ProviderReplayEntry => ({
      type: "emit_inbound",
      frame: {
        type: "sdk.event",
        event: {
          id: `evt_toolsuccess_${id}`,
          created: 1,
          type: "session.tool.success",
          data: {
            sessionID: SESSION,
            assistantMessageID: "msg_assistant",
            id,
            content: [{ type: "text", text: "The subagent is working in the background." }],
            metadata: { sessionID: CHILD, status: "running" },
            executed: true,
          },
          durable: { aggregateID: SESSION, seq: 1, version: 2 },
        },
      },
    });
    const _callAgain = (
      input: Record<string, unknown>,
      { id = "call-again", writesRules = true } = {},
    ): ReadonlyArray<ProviderReplayEntry> => {
      const tool = { sessionID: SESSION, assistantMessageID: "msg_assistant", id };
      return [
        event("session.tool.input.started", { ...tool, name: "subagent" }),
        event("session.tool.called", {
          ...tool,
          name: "subagent",
          input: { description: "Again", prompt: "also this", sessionID: CHILD, ...input },
          executed: false,
        }),
        event("session.tool.progress", {
          ...tool,
          metadata: { sessionID: CHILD, status: "running" },
        }),
        // The adapter writes a child's rules only when they changed.
        ...(writesRules
          ? [
              out("session.update", { sessionID: CHILD, permissions: "<any>" }),
              reply("session.update", null),
            ]
          : []),
        returnedRunning(tool.id),
      ];
    };
    const _childReport = (inboxID: string, text: string, description = "Sleep") =>
      event("session.inbox.enqueued", {
        inboxID,
        sessionID: SESSION,
        item: {
          type: "synthetic",
          payload: {
            text: `<subagent sessionID="${CHILD}" state="completed" description="${description}">\n${text}\n</subagent>`,
            description,
            metadata: { source: "subagent", childID: CHILD, agent: "General", state: "completed" },
          },
          delivery: "steer",
        },
      });
    const _watchCalls = (
      runtime: ProviderAdapter.ProviderAdapterSessionRuntime,
      thread: OrchestrationV2ProviderThread,
    ) =>
      Effect.gen(function* () {
        const calls = new Map<string, { status: string; result: string | null }>();
        const callsById = new Map<string, { status: string; result: string | null }>();
        const childTurns = new Map<string, string>();
        const callsAtChildTurnStart = new Map<
          string,
          Record<string, { status: string; result: string | null }>
        >();
        const state: { roster: ReadonlyArray<unknown> | undefined } = { roster: undefined };
        let wake = yield* Deferred.make<void>();
        yield* runtime.events.pipe(
          Stream.tap((event) =>
            Effect.gen(function* () {
              if (event.type === "subagent.updated") {
                callsById.set(event.subagent.nativeTaskRef?.nativeId ?? "", {
                  status: event.subagent.status,
                  result: event.subagent.result,
                });
              }
              if (event.type === "subagent.updated" && event.subagent.title !== null) {
                calls.set(event.subagent.title, {
                  status: event.subagent.status,
                  result: event.subagent.result,
                });
              }
              if (
                event.type === "provider_thread.updated" &&
                event.providerThread.id === thread.id
              ) {
                state.roster = event.providerThread.pendingBackgroundTasks;
              }
              const id =
                event.type === "provider_turn.updated"
                  ? event.providerTurn.nativeTurnRef?.nativeId
                  : undefined;
              if (
                event.type === "provider_turn.updated" &&
                id?.startsWith(`${CHILD}:turn:`) === true
              ) {
                if (!childTurns.has(id)) {
                  callsAtChildTurnStart.set(id, Object.fromEntries(calls));
                }
                childTurns.set(id, event.providerTurn.status);
              }
              yield* Deferred.succeed(wake, undefined);
            }),
          ),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const until = (check: () => boolean): Effect.Effect<void> =>
          Effect.suspend(() => {
            if (check()) return Effect.void;
            return Effect.gen(function* () {
              wake = yield* Deferred.make<void>();
              if (check()) return;
              yield* Deferred.await(wake);
              yield* until(check);
            });
          });
        return { calls, callsById, callsAtChildTurnStart, childTurns, state, until };
      });
    const _launchedAndRunning = [
      ...backgroundLaunch(CHILD),
      returnedRunning("call-background"),
      event("session.execution.started", { sessionID: CHILD }),
    ];

    const MIDDLE = "ses_middle0000000000000000000";
    const DEEP = "ses_grandchild00000000000000";
    const toolOf = (session: string, id: string) => ({
      sessionID: session,
      assistantMessageID: `msg_assistant_${id}`,
      id,
    });
    const _deepReport = (state: "completed" | "cancelled") =>
      event("session.inbox.enqueued", {
        inboxID: "msg_deep_report",
        sessionID: MIDDLE,
        item: {
          type: "synthetic",
          payload: {
            text: `<subagent sessionID="${DEEP}" state="${state}" description="Deep">\nDEEP_OK\n</subagent>`,
            description: "Deep",
            metadata: { source: "subagent", childID: DEEP, agent: "General", state },
          },
          delivery: "steer",
        },
      });
    const _nestedLaunch: ReadonlyArray<ProviderReplayEntry> = [
      out("session.prompt", { sessionID: SESSION, text: "<any>" }),
      promptAccepted,
      event("session.execution.started", { sessionID: SESSION }),
      event("session.tool.input.started", { ...toolOf(SESSION, "call-middle"), name: "subagent" }),
      event("session.tool.called", {
        ...toolOf(SESSION, "call-middle"),
        name: "subagent",
        input: { description: "Middle", prompt: "delegate" },
        executed: false,
      }),
      event("session.created", { ...childCreated(MIDDLE), title: "Middle" }),
      event("session.tool.progress", {
        ...toolOf(SESSION, "call-middle"),
        metadata: { sessionID: MIDDLE, status: "running" },
      }),
      event("session.execution.started", { sessionID: MIDDLE }),
      event("session.tool.input.started", { ...toolOf(MIDDLE, "call-deep"), name: "subagent" }),
      event("session.tool.called", {
        ...toolOf(MIDDLE, "call-deep"),
        name: "subagent",
        input: { description: "Deep", prompt: "sleep", background: true },
        executed: false,
      }),
      event("session.created", { ...childCreated(DEEP), parentID: MIDDLE, title: "Deep" }),
      event("session.tool.progress", {
        ...toolOf(MIDDLE, "call-deep"),
        metadata: { sessionID: DEEP, status: "running" },
      }),
      event("session.tool.success", {
        ...toolOf(MIDDLE, "call-deep"),
        content: [{ type: "text", text: "The subagent is working in the background." }],
        metadata: { sessionID: DEEP, status: "running", truncated: false },
        executed: false,
      }),
      event("session.execution.started", { sessionID: DEEP }),
      event("session.execution.succeeded", { sessionID: MIDDLE }),
      event("session.tool.success", {
        ...toolOf(SESSION, "call-middle"),
        content: [{ type: "text", text: `<subagent sessionID="${MIDDLE}" state="completed">` }],
        metadata: { sessionID: MIDDLE, status: "completed", truncated: false },
        executed: false,
      }),
      event("session.execution.succeeded", { sessionID: SESSION }),
    ];
    const _watchNested = (runtime: ProviderAdapter.ProviderAdapterSessionRuntime) =>
      Effect.gen(function* () {
        const deep: Array<string> = [];
        const middleTurns = new Map<string, string>();
        const pendingSnapshots = new Map<string, boolean>();
        const variants = new Map<string, unknown>();
        let rootVariant: unknown;
        const terminals: Array<string> = [];
        const changed = yield* Deferred.make<void>();
        let wake = changed;
        yield* runtime.events.pipe(
          Stream.tap((event) =>
            Effect.gen(function* () {
              if (event.type === "turn.terminal") terminals.push(event.status);
              if (event.type === "provider_thread.updated") {
                const nativeId = event.providerThread.nativeThreadRef?.nativeId;
                if (nativeId != null && event.pendingBackgroundWork !== undefined) {
                  pendingSnapshots.set(nativeId, event.pendingBackgroundWork);
                }
                const variant =
                  event.providerThread.nativeMetadata?.modelSelection?.options?.[0]?.value;
                if (nativeId != null) variants.set(nativeId, variant);
                if (nativeId === SESSION) rootVariant = variant;
              }
              if (event.type === "subagent.updated" && event.subagent.title === "Deep") {
                deep.push(event.subagent.status);
              }
              const native =
                event.type === "provider_turn.updated" ? event.providerTurn : undefined;
              const id = native?.nativeTurnRef?.nativeId;
              if (native !== undefined && id?.startsWith(`${MIDDLE}:turn:`) === true) {
                middleTurns.set(id, native.status);
              }
              yield* Deferred.succeed(wake, undefined);
            }),
          ),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const until = (check: () => boolean): Effect.Effect<void> =>
          Effect.suspend(() => {
            if (check()) return Effect.void;
            return Effect.gen(function* () {
              wake = yield* Deferred.make<void>();
              if (check()) return;
              yield* Deferred.await(wake);
              yield* until(check);
            });
          });
        return {
          deep,
          middleTurns,
          terminals,
          pendingSnapshots,
          variants,
          get rootVariant() {
            return rootVariant;
          },
          until,
        };
      });

    const _stopTimedOut: ReadonlyArray<ProviderReplayEntry> = [
      out("session.prompt", { sessionID: SESSION, text: "<any>" }),
      promptAccepted,
      out("session.interrupt", { sessionID: SESSION }),
      reply("session.interrupt", "<hang>"),
    ];
    const secondTurn = (thread: OrchestrationV2ProviderThread) => ({
      ...turnInput(thread),
      runId: RunId.make("run:opencode2-adapter:2"),
      runOrdinal: 2,
      providerTurnOrdinal: 2,
      attemptId: RunAttemptId.make("attempt:opencode2-adapter:2"),
    });
    const _stopFirstTurn = (
      runtime: ProviderAdapter.ProviderAdapterSessionRuntime,
      thread: OrchestrationV2ProviderThread,
    ) =>
      Effect.gen(function* () {
        yield* runtime.startTurn(turnInput(thread));
        const interrupt = yield* runtime
          .interruptTurn({ providerThread: thread, providerTurnId: yield* providerTurnId })
          .pipe(Effect.forkScoped);
        yield* TestClock.adjust("11 seconds");
        yield* Fiber.join(interrupt).pipe(Effect.flip);
      });
    const _terminals = (runtime: ProviderAdapter.ProviderAdapterSessionRuntime, count: number) =>
      runtime.events.pipe(
        Stream.filter(
          (
            event,
          ): event is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }> =>
            event.type === "turn.terminal",
        ),
        Stream.take(count),
        Stream.runCollect,
        Effect.forkScoped,
      );

    // regression: #30193 an unanswered Stop showed the turn interrupted while its tool kept running

    const _reconnected = (
      active: Record<string, unknown>,
      ended?: "succeeded",
      assistant: Record<string, unknown> = {},
      deliveredSteer?: string,
    ) => [
      { type: "runtime_exit", status: "success" } as const,
      out("event.subscribe"),
      out("session.active"),
      replyData("session.active", active),
      out("message.list", { sessionID: SESSION, order: "desc", limit: "50" }),
      reply("message.list", {
        data: [
          ...(ended === undefined
            ? []
            : [{ id: "msg_idle_gap", time: { created: 3 }, type: "idle", outcome: ended }]),
          {
            id: "msg_assistant_gap",
            time: { created: 2 },
            type: "assistant",
            agent: "build",
            model: { id: "big-pickle", providerID: "opencode", variant: "default" },
            content: [
              { type: "text", text: "Sent while the stream was down." },
              {
                type: "tool",
                id: "call_gap",
                name: "shell",
                executed: true,
                state: {
                  status: "completed",
                  input: { command: "echo GAP" },
                  content: [{ type: "text", text: "GAP" }],
                  metadata: {},
                },
                time: { created: 2, ran: 2, completed: 2 },
              },
            ],
            finish: "stop",
            ...assistant,
          },
          ...(deliveredSteer === undefined
            ? []
            : [{ id: deliveredSteer, time: { created: 2 }, text: "steered", type: "user" }]),
          {
            id: "msg_0eb735d41001NJee1EvVePJAK5",
            time: { created: 1 },
            text: "hi",
            type: "user",
          },
        ],
        cursor: {},
      }),
    ];
    const _openRequests = (
      permissions: ReadonlyArray<unknown>,
      forms: ReadonlyArray<unknown> = [],
    ): ReadonlyArray<ProviderReplayEntry> => [
      out("permission.list", { sessionID: SESSION }),
      replyData("permission.list", permissions),
      out("session.form.list", { sessionID: SESSION }),
      replyData("session.form.list", forms),
    ];

    const _turnItems = (collected: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>) =>
      collected.flatMap((event) =>
        event.type === "turn_item.updated"
          ? [`${event.turnItem.type}:${event.turnItem.status}`]
          : [],
      );

    // A cancel without a message aborts the asking session's step, so the child would never report.

    // regression: #37816

    const userMcpName = (server: string) => `t3u-c26f2f1f-${server}`;
    const _setUserTools = (servers: ReadonlyArray<string>, disabledSkills: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        yield* mcpSessions.set({
          environmentId: EnvironmentId.make("environment:opencode2-adapter"),
          threadId,
          providerSessionId: "mcp:opencode2-adapter",
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1:3773/mcp",
          authorizationHeader: "Bearer thread-credential",
          browserToolsAvailable: false,
          tools: {
            servers: servers.map((name) => ({
              name,
              transport: { type: "http" as const, url: `https://${name}.example/mcp`, headers: [] },
            })),
            disabledSkills,
            fingerprint: [...servers, ...disabledSkills].join(","),
          },
        });
      });
    const _userToolRules = (
      servers: ReadonlyArray<string>,
      disabledSkills: ReadonlyArray<string>,
      stale: ReadonlyArray<string> = [],
    ) =>
      out("session.update", {
        sessionID: SESSION,
        permissions: [
          ...externalT3Rules,
          ...[
            ...servers.map((name) => ({
              action: `${userMcpName(name)}_*`,
              resource: "*",
              effect: "allow",
            })),
            ...stale.map((name) => ({
              action: `${userMcpName(name)}_*`,
              resource: "*",
              effect: "deny",
            })),
          ].toSorted((left, right) => left.action.length - right.action.length),
          ...disabledSkills.map((name) => ({ action: "skill", resource: name, effect: "deny" })),
        ],
      });
    const _addUserMcp = (server: string) => [
      out("mcp.add", {
        server: userMcpName(server),
        "location[directory]": WORK,
        config: { type: "remote", url: `https://${server}.example/mcp` },
      }),
      reply("mcp.add", null),
    ];
    const _removeUserMcp = (server: string) =>
      out("mcp.remove", { server: userMcpName(server), "location[directory]": WORK });

    // regression: #16142 OpenCode 2 threads were missing T3 Code's MCP tools

    const _partialCatalog = {
      location: { directory: WORK },
      data: [{ ...modelCatalog.data[0]!, id: "other-model", modelID: "other-model" }],
    };
    const _coldStartStepEnded = event("session.step.ended", {
      sessionID: SESSION,
      assistantMessageID: "msg_0eb735d5b001oAFVeY5jz3WD4Z",
      finish: "stop",
      cost: 0,
      tokens: { input: 1200, output: 40, reasoning: 0, cache: { read: 300, write: 0 } },
    });
    const _runColdStartTurn = (entries: ReadonlyArray<ProviderReplayEntry>) =>
      Effect.gen(function* () {
        const runtime = yield* openCode2ReplayRuntime(entries);
        const thread = yield* runtime.resumeThread({
          providerThread: providerThread(yield* DateTime.now),
          threadId,
          modelSelection: bigPickle,
          runtimePolicy: policy(),
        });
        const turn = yield* runtime.events.pipe(
          Stream.filter(
            (e) => e.type === "provider_turn.updated" && e.providerTurn.completedAt !== null,
          ),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* runtime.startTurn(turnInput(thread));
        const settled = Option.getOrUndefined(yield* Fiber.join(turn));
        assert.equal(
          settled?.type === "provider_turn.updated"
            ? settled.providerTurn.tokenUsage?.maxTokens
            : null,
          160_000,
        );
        assert.equal(runtime.getModelContextWindow?.(bigPickle, WORK), 160_000);
      });

    const ASSISTANT = "msg_0eb735d5b001oAFVeY5jz3WD4Z";
    const rateLimited = {
      type: "provider.rate-limit",
      message: "Rate limit exceeded: free-models-per-min.",
      status: 429,
    };
    /**
     * OpenCode numbers the request it retries with, so its first retry is
     * attempt 2, and stamps `at` from the clock behind the event's `created` (1 here).
     */
    const _retryScheduled = (attempt: number, delayMs: number) =>
      event("session.retry.scheduled", {
        sessionID: SESSION,
        assistantMessageID: ASSISTANT,
        attempt,
        at: 1 + delayMs,
        error: rateLimited,
      });
    const _retrying = {
      class: "usage_limit",
      message: rateLimited.message,
      code: rateLimited.type,
      retryable: true,
    } satisfies OrchestrationV2ProviderFailure;
    const _firstRetry = { attempt: 1, maxAttempts: null, retryDelayMs: 2_000 };
    const _errorRows = (collected: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>) =>
      collected.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "error"
          ? [event.turnItem]
          : [],
      );
    const _runRetryTurn = (
      entries: ReadonlyArray<ProviderReplayEntry>,
      gate?: ProviderReplayGate,
    ) =>
      Effect.gen(function* () {
        const { runtime, thread } = yield* resumed(
          [
            out("session.prompt", { sessionID: SESSION, text: "<any>" }),
            promptAccepted,
            event("session.execution.started", { sessionID: SESSION }),
            ...entries,
          ],
          gate === undefined ? undefined : { replayGate: gate },
        );
        const retryShown = yield* Deferred.make<void>();
        const collected = yield* runtime.events.pipe(
          Stream.tap((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "error"
              ? Deferred.succeed(retryShown, undefined)
              : Effect.void,
          ),
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* runtime.startTurn(turnInput(thread));
        if (gate !== undefined) {
          yield* Deferred.await(retryShown);
          yield* TestClock.adjust("5 seconds");
          gate.releaseAll();
        }
        return yield* Fiber.join(collected);
      });

    // regression: #16775 unchanged session status updates were rewritten on every event

    it.effect.each([
      { state: "delivered", ambiguous: false },
      { state: "cancelled", ambiguous: false },
      { state: "delivered", ambiguous: true },
      { state: "cancelled", ambiguous: true },
      { state: "missing", ambiguous: true },
    ] as const)(
      "settles an exact OpenCode inbox outcome: $state, ambiguous submit=$ambiguous",
      ({ state, ambiguous }) =>
        Effect.gen(function* () {
          const messageId = MessageId.make("message:opencode2-adapter:steer");
          const inboxID = `msg_t3_steer_${SESSION}:${messageId}`;
          const gate = makeProviderReplayGate(["late-outcome"]);
          const { runtime, thread } = yield* resumed(
            [
              out("session.prompt", { sessionID: SESSION, text: "<any>" }),
              promptAccepted,
              event("session.execution.started", { sessionID: SESSION }),
              out("session.prompt", {
                sessionID: SESSION,
                id: inboxID,
                text: "<any>",
                delivery: "steer",
              }),
              ambiguous
                ? reply("session.prompt", {
                    status: 500,
                    body: { _tag: "UnknownError", message: "Steer submit outcome is unknown" },
                  })
                : replyData("session.prompt", {
                    id: inboxID,
                    sessionID: SESSION,
                    time: { created: 1790656601500 },
                    type: "user",
                    payload: { text: "Delegated task completed" },
                    delivery: "steer",
                  }),
              ...(state === "missing"
                ? []
                : [
                    event(
                      `session.inbox.${state}`,
                      {
                        sessionID: SESSION,
                        inboxID: "msg_other",
                      },
                      "late-outcome",
                    ),
                    event(`session.inbox.${state}`, { sessionID: SESSION, inboxID }),
                    event(`session.inbox.${state}`, { sessionID: SESSION, inboxID }),
                  ]),
              event(
                "session.execution.succeeded",
                { sessionID: SESSION },
                state === "missing" ? "late-outcome" : undefined,
              ),
            ],
            { replayGate: gate },
          );
          const outcomes: Array<readonly [string, string]> = [];
          const terminal = yield* runtime.events.pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* runtime.startTurn(turnInput(thread));
          const result = yield* runtime
            .steerTurn({
              threadId,
              runId: RunId.make("run:opencode2-adapter"),
              providerThread: thread,
              providerTurnId: yield* providerTurnId,
              message: {
                ...turnInput(thread).message,
                messageId,
                text: "Delegated task completed",
              },
              onNativeSteerOutcome: (outcome, id) =>
                Effect.sync(() => void outcomes.push([outcome, id])),
            })
            .pipe(Effect.exit);
          if (ambiguous) assert.isTrue(Exit.isFailure(result));
          else assert.deepEqual(result, Exit.succeed("awaiting_native_delivery"));
          assert.deepEqual(outcomes, []);
          gate.release("late-outcome");
          yield* Fiber.join(terminal);
          assert.deepEqual(
            outcomes,
            state === "missing" ? [] : [[state === "delivered" ? "accepted" : "refused", inboxID]],
          );
        }),
    );

    it.effect("takes back a stranded steer again when its first cancel failed", () =>
      Effect.gen(function* () {
        const steerId = `msg_t3_steer_${SESSION}:message:opencode2-adapter:steer`;
        const cancelOut = out("session.inbox.cancel", { sessionID: SESSION, inboxID: steerId });
        const { runtime, thread } = yield* resumed([
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.started", { sessionID: SESSION }),
          out("session.prompt", {
            sessionID: SESSION,
            id: steerId,
            text: "<any>",
            delivery: "steer",
          }),
          replyData("session.prompt", {
            id: steerId,
            sessionID: SESSION,
            time: { created: 1790656601500 },
            type: "user",
            payload: { text: "Also say STEERED." },
            delivery: "steer",
          }),
          out("session.interrupt", { sessionID: SESSION }),
          reply("session.interrupt", { interrupted: true }),
          event("session.execution.interrupted", { sessionID: SESSION }),
          cancelOut,
          reply("session.inbox.cancel", {
            status: 500,
            body: { _tag: "UnknownError", message: "busy" },
          }),
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.started", { sessionID: SESSION }),
          event("session.execution.succeeded", { sessionID: SESSION }),
          cancelOut,
          reply("session.inbox.cancel", null),
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.started", { sessionID: SESSION }),
          event("session.execution.succeeded", { sessionID: SESSION }),
        ]);
        const seen: Array<string> = [];
        const ended = yield* Deferred.make<void>();
        const nextEnded = yield* Deferred.make<void>();
        // One consumer reads every terminal; a second reader would race it for the queue.
        const thirdEnded = yield* Deferred.make<void>();
        yield* runtime.events.pipe(
          Stream.tap((event) =>
            Effect.gen(function* () {
              if (event.type !== "turn.terminal") return;
              seen.push(event.status);
              if (seen.length === 1) yield* Deferred.succeed(ended, undefined);
              if (seen.length === 2) yield* Deferred.succeed(nextEnded, undefined);
              if (seen.length === 3) yield* Deferred.succeed(thirdEnded, undefined);
            }),
          ),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* runtime.startTurn(turnInput(thread));
        yield* runtime.steerTurn({
          threadId,
          runId: RunId.make("run:opencode2-adapter"),
          providerThread: thread,
          providerTurnId: yield* providerTurnId,
          message: {
            ...turnInput(thread).message,
            messageId: MessageId.make("message:opencode2-adapter:steer"),
            text: "Also say STEERED.",
          },
        });
        yield* runtime.interruptTurn({
          providerThread: thread,
          providerTurnId: yield* providerTurnId,
        });
        yield* Deferred.await(ended);
        yield* runtime.startTurn(secondTurn(thread));
        yield* Deferred.await(nextEnded);
        yield* runtime.startTurn({
          ...secondTurn(thread),
          runId: RunId.make("run:opencode2-adapter:3"),
          runOrdinal: 3,
          providerTurnOrdinal: 3,
          attemptId: RunAttemptId.make("attempt:opencode2-adapter:3"),
        });
        yield* Deferred.await(thirdEnded);
      }),
    );

    // regression: #24549 a Stop whose interrupted event never arrives blocked the next fork

    it.effect("refuses to fork a stopped session OpenCode still runs", () =>
      Effect.gen(function* () {
        const { runtime, thread } = yield* resumed([
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.started", { sessionID: SESSION }),
          out("session.interrupt", { sessionID: SESSION }),
          reply("session.interrupt", { interrupted: true }),
          out("session.active"),
          reply("session.active", { data: { [SESSION]: { type: "running" } } }),
        ]);
        yield* runtime.startTurn(turnInput(thread));
        yield* runtime.interruptTurn({
          providerThread: thread,
          providerTurnId: yield* providerTurnId,
        });
        const refused = yield* runtime
          .forkThread({
            sourceProviderThread: thread,
            targetThreadId: ThreadId.make("thread:opencode2-adapter:fork"),
          })
          .pipe(Effect.flip);
        assert.equal(refused._tag, "ProviderAdapterProtocolError");
      }),
    );

    it.effect("asks the server before forking a session this runtime has not loaded", () =>
      Effect.gen(function* () {
        const runtime = yield* openCode2ReplayRuntime([
          ...opening,
          out("session.active"),
          reply("session.active", { data: { [SESSION]: { type: "running" } } }),
        ]);
        const refused = yield* runtime
          .forkThread({
            sourceProviderThread: providerThread(yield* DateTime.now),
            targetThreadId: ThreadId.make("thread:opencode2-adapter:fork"),
          })
          .pipe(Effect.flip);
        assert.equal(refused._tag, "ProviderAdapterProtocolError");
      }).pipe(Effect.scoped),
    );

    it.effect("lets the next turn start when a rollback's stage never answers", () =>
      Effect.gen(function* () {
        const prompted = `msg_t3_turn_${SESSION}:attempt:earlier`;
        const { runtime, thread } = yield* resumed([
          ...messageGet(prompted, { text: "earlier", type: "user" }),
          out("session.revert.stage", { sessionID: SESSION, messageID: prompted, files: false }),
          reply("session.revert.stage", "<hang>"),
          out("session.revert.clear", { sessionID: SESSION }),
          reply("session.revert.clear", null),
          event("session.execution.started", { sessionID: SESSION }),
          event("session.execution.succeeded", { sessionID: SESSION }),
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
          event("session.execution.started", { sessionID: SESSION }),
          event("session.execution.succeeded", { sessionID: SESSION }),
        ]);
        const now = yield* DateTime.now;
        const earlier = {
          id: ProviderTurnId.make("provider-turn:earlier"),
          providerThreadId: thread.id,
          nodeId: NodeId.make("node:earlier"),
          runAttemptId: RunAttemptId.make("attempt:earlier"),
          nativeTurnRef: {
            driver: OPENCODE_PROVIDER,
            nativeId: prompted,
            strength: "weak" as const,
          },
          ordinal: 1,
          status: "completed" as const,
          startedAt: now,
          completedAt: now,
        };
        const rollback = yield* runtime
          .rollbackThread({
            providerThread: thread,
            target: {
              type: "thread_start",
              checkpointId: CheckpointId.make("checkpoint:start"),
              appRunOrdinal: 0,
            },
            providerThreadTurns: [earlier],
          })
          .pipe(Effect.exit, Effect.forkScoped);
        yield* TestClock.adjust("11 seconds");
        assert.isTrue(Exit.isFailure(yield* Fiber.join(rollback)));
        const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
        yield* runtime.startTurn(turnInput(thread));
        assert.equal((yield* Fiber.join(terminal))?.status, "completed");
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );

    it.effect("refuses to fork a session while its turn runs", () =>
      Effect.gen(function* () {
        const { runtime, thread } = yield* resumed([
          out("session.prompt", { sessionID: SESSION, text: "<any>" }),
          promptAccepted,
        ]);
        yield* runtime.startTurn(turnInput(thread));
        const refused = yield* runtime
          .forkThread({
            sourceProviderThread: thread,
            targetThreadId: ThreadId.make("thread:opencode2-adapter:fork"),
          })
          .pipe(Effect.flip);
        assert.equal(refused._tag, "ProviderAdapterProtocolError");
      }).pipe(Effect.scoped),
    );

    it.effect.each(["native", "orchestration"] as const)(
      "keeps a fork's %s thread identity through its first turn",
      (identity) =>
        Effect.gen(function* () {
          const FORK = "ses_f1484db83ffeLGtrRCFimo1H0e";
          const targetThreadId = ThreadId.make("thread:opencode2-adapter:fork");
          const runtime = yield* openCode2ReplayRuntime([
            ...opening,
            out("session.get", { sessionID: SESSION }),
            replyData("session.get", sessionInfo()),
            ...noOpenRequests,
            out("session.active"),
            replyData("session.active", {}),
            out("session.fork", { sessionID: SESSION }),
            replyData("session.fork", sessionInfo({ id: FORK })),
            out("session.update", {
              sessionID: FORK,
              permissions: [
                { action: "*", resource: "*", effect: "allow" },
                { action: "t3-code-*", resource: "*", effect: "deny" },
                { action: "t3-code-7c81f4ba96860743_*", resource: "*", effect: "allow" },
                { action: "t3u-*", resource: "*", effect: "deny" },
                browserRule,
                ...automationRules,
              ],
            }),
            reply("session.update", null),
            out("session.instructions.entry.put", {
              sessionID: FORK,
              key: "t3-code",
              value: "<any>",
            }),
            reply("session.instructions.entry.put", null),
            out("session.prompt", { sessionID: FORK, text: "hi" }),
            replyData("session.prompt", {
              id: PROMPT_ID,
              sessionID: FORK,
              time: { created: 1790656601410 },
              type: "user",
              payload: { text: "hi" },
              delivery: "steer",
            }),
            event("session.execution.started", { sessionID: FORK }),
            event("session.execution.succeeded", { sessionID: FORK }),
          ]);
          const source = yield* runtime.resumeThread({
            providerThread: providerThread(yield* DateTime.now),
            threadId,
            modelSelection: bigPickle,
            runtimePolicy: policy(),
          });
          const refused = yield* runtime
            .forkThread({ sourceProviderThread: source, targetThreadId, runtimePolicy: policy() })
            .pipe(
              Effect.provideService(
                Admission.CurrentRevalidation,
                Effect.fail(
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: OPENCODE_PROVIDER,
                    detail: "Start stopped",
                  }),
                ),
              ),
              Effect.result,
            );
          assert.equal(refused._tag, "Failure");
          const forked = yield* runtime.forkThread({
            sourceProviderThread: source,
            targetThreadId,
            runtimePolicy: policy(),
          });
          const expectedId =
            identity === "native"
              ? forked.id
              : ProviderThreadId.make("provider-thread:orchestration-owned-fork");
          // Orchestration binds the returned native fork to its already-recorded thread ID.
          const input = {
            ...turnInput({ ...forked, id: expectedId }),
            threadId: targetThreadId,
          };
          const collected = yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
            Effect.forkScoped,
          );
          yield* runtime.startTurn(input);
          const seen = yield* Fiber.join(collected);
          const turns = seen.filter((event) => event.type === "provider_turn.updated");
          assert.deepEqual(
            turns.map(({ providerTurn }) => [providerTurn.providerThreadId, providerTurn.status]),
            [
              [expectedId, "running"],
              [expectedId, "completed"],
            ],
          );
          const threads = seen.filter((event) => event.type === "provider_thread.updated");
          assert.deepEqual(
            threads.map(({ providerThread }) => [providerThread.id, providerThread.status]),
            [
              [source.id, "idle"],
              [expectedId, "active"],
              [expectedId, "idle"],
            ],
          );
          for (const { providerThread } of threads.slice(1)) {
            assert.deepEqual(providerThread.nativeThreadRef, forked.nativeThreadRef);
            assert.equal(providerThread.providerSessionId, forked.providerSessionId);
            assert.deepEqual(providerThread.forkedFrom, { providerThreadId: source.id });
            assert.deepEqual(providerThread.nativeMetadata, forked.nativeMetadata);
          }
          const terminal = seen.find((event) => event.type === "turn.terminal");
          assert.isDefined(terminal);
          assert.equal(terminal?.providerThreadId, expectedId);
          assert.equal(terminal?.status, "completed");
          assert.equal(terminal?.evidenceKind, "provider_result");
          assert.deepEqual(terminal?.providerTurn, turns.at(-1)?.providerTurn);
          assert.equal(terminal?.providerTurn?.runAttemptId, input.attemptId);
          assert.equal(terminal?.providerTurnId, turns[0]?.providerTurn.id);
          assert.equal(terminal?.runOrdinal, input.runOrdinal);
        }).pipe(Effect.scoped),
    );
  });

  const providerTurnId = Effect.gen(function* () {
    const ids = yield* IdAllocator.IdAllocatorV2;
    return ids.derive.providerTurn({
      driver: OPENCODE_PROVIDER,
      nativeTurnId: `${SESSION}:attempt:attempt:opencode2-adapter`,
    });
  }).pipe(Effect.provide(IdAllocator.layer));

  it.effect.each(["text", "reasoning"] as const)(
    "finalizes buffered %s before a lost OpenCode 2 stream ends the session",
    (kind) =>
      Effect.gen(function* () {
        const buffered = yield* Deferred.make<void>();
        const reconnectObservedExit = yield* Deferred.make<void>();
        const { runtime, thread } = yield* resumed(
          [
            out("session.prompt", { sessionID: SESSION, text: "<any>" }),
            promptAccepted,
            event(`session.${kind}.started`, {
              sessionID: SESSION,
              assistantMessageID: "msg_buffered_exit",
              ordinal: 0,
              ...(kind === "reasoning" ? { state: { reasoningField: "reasoning_content" } } : {}),
            }),
            event(`session.${kind}.delta`, {
              sessionID: SESSION,
              assistantMessageID: "msg_buffered_exit",
              ordinal: 0,
              delta: "Answer preserved across provider exit.",
            }),
            { type: "runtime_exit", status: "success" },
          ],
          {
            // The replay closes SSE separately from the owned process signal that bounds recovery.
            processExit: Deferred.await(buffered).pipe(
              Effect.tap(() => Deferred.succeed(reconnectObservedExit, undefined)),
            ),
          },
        );
        const itemType = kind === "text" ? "assistant_message" : "reasoning";
        const events = yield* runtime.events.pipe(
          Stream.tap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === itemType &&
            event.turnItem.status === "running" &&
            event.turnItem.text === "Answer preserved across provider exit."
              ? Deferred.succeed(buffered, undefined)
              : Effect.void,
          ),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* runtime.startTurn(turnInput(thread));
        yield* Deferred.await(reconnectObservedExit);
        yield* TestClock.adjust("1 minute");
        const collected = Array.from(yield* Fiber.join(events));
        const items = collected.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === itemType
            ? [event.turnItem]
            : [],
        );
        const first = items[0]!;
        const last = items.at(-1)!;
        assert.equal(first.status, "running");
        assert.equal(last.status, "completed");
        if (last.type !== "assistant_message" && last.type !== "reasoning") {
          return assert.fail("Expected buffered text or reasoning item");
        }
        assert.equal(last.text, "Answer preserved across provider exit.");
        assert.isFalse(last.streaming);
        assert.equal(last.id, first.id);
        assert.equal(last.providerTurnId, first.providerTurnId);
        assert.lengthOf(
          items.filter((item) => item.status === "completed"),
          1,
        );
        const completionIndex = collected.findIndex(
          (event) => event.type === "turn_item.updated" && event.turnItem === last,
        );
        const terminalIndex = collected.findIndex((event) => event.type === "turn.terminal");
        assert.isTrue(completionIndex < terminalIndex);
        assert.lengthOf(
          collected.filter((event) => event.type === "turn.terminal"),
          1,
        );
        const terminal = collected.find((event) => event.type === "turn.terminal");
        assert.isDefined(terminal);
        assert.deepInclude(terminal, {
          status: "failed",
          threadDisposition: "broken",
          evidenceKind: "local_failure",
          providerThreadId: thread.id,
        });
        assert.equal(terminal.providerTurnId, first.providerTurnId);
        if (kind === "text") {
          const message = collected.findLast((event) => event.type === "message.updated");
          assert.equal(
            message?.type === "message.updated" ? message.message.text : undefined,
            last.text,
          );
          assert.equal(
            message?.type === "message.updated" ? message.message.streaming : undefined,
            false,
          );
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.merge(TestClock.layer(), McpProviderSessions.layer)),
      ),
  );
});
