import * as Digest from "effect/crypto/Digest";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import { ClaudeSettings, CodexSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import * as CodexClient from "effect-codex-app-server/client";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../../config.ts";
import * as CodexSampleUsage from "../../usage/CodexSampleUsage.ts";
import * as Codex from "../../orchestration-v2/Adapters/CodexAdapter.ts";
import * as Claude from "../../orchestration-v2/Adapters/ClaudeAdapter.ts";

const codexSettings = Schema.decodeSync(CodexSettings)({});
const claudeSettings = Schema.decodeSync(ClaudeSettings)({});
const decodeCodexRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optionalKey(Schema.Number),
      method: Schema.String,
      params: Schema.optionalKey(Schema.Unknown),
    }),
  ),
);
const encodeCodexReply = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ id: Schema.Number, result: Schema.Unknown })),
);

/** Exercises the shipped adapter runtime. The synthetic transport proves only
 * request routing/configuration and bounded fixture behavior, not live providers. */
export const makeAdapterRuntimeProbe = Effect.fn("C9.makeAdapterRuntimeProbe")(function* (
  driver: "codex" | "claudeAgent",
  threadId: ThreadId,
  session: McpProviderSessionConfig,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const config = yield* ServerConfig.ServerConfig;
  const random = yield* SecureRandom.SecureRandom;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const paths = yield* Path.Path;
  const sessions = yield* McpSessions.McpProviderSessions;
  yield* sessions.set(session);
  const modelSelection: ModelSelection = {
    instanceId: session.providerInstanceId,
    model: driver === "codex" ? "gpt-5.4" : "claude-sonnet-4-6",
  };
  const observed: Array<{ method: string; cwd: string | null; mcp: boolean; resume: boolean }> = [];
  const nativeThreadId = "native-c9";
  if (driver !== "codex") {
    // Claude resumes only a conversation its home holds; the synthetic CLI
    // saved this one on the first run.
    const projectDir = paths.join(config.stateDir, "projects", "-workspace");
    yield* fileSystem.makeDirectory(projectDir, { recursive: true }).pipe(Effect.orDie);
    yield* fileSystem
      .writeFileString(
        paths.join(projectDir, `${nativeThreadId}.jsonl`),
        `{"type":"user","message":{"role":"user","content":"hello"},"sessionId":"${nativeThreadId}"}\n`,
      )
      .pipe(Effect.orDie);
  }
  const nativeThread = (cwd: string) => ({
    id: nativeThreadId,
    sessionId: nativeThreadId,
    cliVersion: "synthetic",
    cwd,
    createdAt: 1,
    ephemeral: false,
    preview: "",
    projectId: null,
    source: "appServer",
    updatedAt: 1,
    turns: [],
    status: { type: "idle" },
    modelProvider: "openai",
    path: paths.join(config.stateDir, "synthetic.jsonl"),
  });
  const respond = (method: string, params: unknown): Effect.Effect<unknown> =>
    Effect.sync(() => {
      const input = params as { cwd?: string; config?: Record<string, unknown>; threadId?: string };
      if (method === "initialize")
        return {
          userAgent: "synthetic",
          codexHome: config.stateDir,
          platformFamily: "unix",
          platformOs: "macos",
        };
      if (method === "thread/start" || method === "thread/resume") {
        observed.push({
          method,
          cwd: input.cwd ?? null,
          mcp: input.config?.["mcp_servers.t3-code"] !== undefined,
          resume: method === "thread/resume",
        });
        const cwd = input.cwd ?? config.stateDir;
        return {
          thread: nativeThread(cwd),
          cwd,
          approvalPolicy: "never",
          approvalsReviewer: "user",
          sandbox: { type: "dangerFullAccess" },
          model: modelSelection.model,
          modelProvider: "openai",
          serviceTier: null,
        };
      }
      if (method === "config/read") return { config: {}, origins: {} };
      if (method === "thread/name/set" && input.threadId === nativeThreadId) return {};
      if (method === "turn/start") {
        observed.push({ method, cwd: input.cwd ?? null, mcp: true, resume: false });
        return {
          turn: {
            id: "native-turn-c9",
            items: [],
            status: "inProgress",
            error: null,
            startedAt: 1,
            completedAt: null,
            durationMs: null,
          },
        };
      }
      if (method === "thread/goal/get") return { goal: null };
      if (method === "thread/unsubscribe") return { status: "notSubscribed" };
      throw new Error(`Unmodelled C9 transport call: ${method}`);
    });
  const openCodex = Effect.gen(function* () {
    const replies = yield* Queue.unbounded<Uint8Array>();
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    // Use the real request queue so the fixture exercises the adapter's enqueue receipt.
    return yield* CodexClient.make(
      Stdio.make({
        args: Effect.succeed([]),
        stdin: Stream.fromQueue(replies),
        stdout: () =>
          Sink.forEach((chunk: string | Uint8Array) =>
            Effect.gen(function* () {
              const request = yield* decodeCodexRequest(
                typeof chunk === "string" ? chunk : decoder.decode(chunk),
              ).pipe(Effect.orDie);
              if (request.id === undefined) return;
              const result = yield* respond(request.method, request.params);
              const reply = encodeCodexReply({ id: request.id, result });
              yield* Queue.offer(replies, encoder.encode(`${reply}\n`));
            }),
          ),
        stderr: () => Sink.drain,
      }),
    );
  });
  const adapter =
    driver === "codex"
      ? yield* Codex.makeCodexAdapter({
          instanceId: modelSelection.instanceId,
          settings: { ...codexSettings, homePath: config.stateDir },
          environment: {},
          digest: yield* Digest.Digest,
          fileSystem,
          idAllocator,
          serverConfig: config,
          sampleUsage: yield* CodexSampleUsage.CodexSampleUsage.pipe(
            Effect.provide(CodexSampleUsage.layer),
          ),
          clientFactory: { open: () => openCodex },
        })
      : yield* Claude.makeClaudeAdapter({
          instanceId: modelSelection.instanceId,
          settings: { ...claudeSettings, homePath: config.stateDir },
          environment: { CLAUDE_CONFIG_DIR: config.stateDir },
          attachmentsDir: config.attachmentsDir,
          random,
          fileSystem,
          path: paths,
          idAllocator,
          queryRunner: {
            allocateSessionId: Effect.succeed("native-c9"),
            open: (input) =>
              Effect.sync(() => {
                observed.push({
                  method: "query/open",
                  cwd: input.options.cwd ?? null,
                  mcp: input.options.mcpServers?.["t3-code"] !== undefined,
                  resume: Boolean(input.options.resume),
                });
                const closed = Deferred.makeUnsafe<void>();
                return {
                  hasListeningServer: Effect.succeed(false),
                  messages: Stream.fromEffect(Deferred.await(closed)).pipe(Stream.drain),
                  close: Deferred.succeed(closed, undefined).pipe(Effect.asVoid),
                  offer: (_message, onQueued) =>
                    Effect.sync(() => {
                      onQueued?.();
                    }),
                  setModel: () => Effect.void,
                  applyFlagSettings: () => Effect.void,
                  setPermissionMode: () => Effect.void,
                  // Native title sync accepts the rename, as the SDK does.
                  renameSession: () => Effect.void,
                  backgroundTasks: () => Effect.succeed(false),
                  mcpServerStatus: Effect.succeed([]),
                  mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                  mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                  reconnectMcpServer: () => Effect.die("unexpected MCP sign-in"),
                  readMcpResource: () => Effect.die("unexpected MCP resource read"),
                  callMcpTool: () => Effect.die("unexpected MCP tool call"),
                  listPermissionRules: Effect.die("unexpected permission rules read"),
                  stopTask: () => Effect.void,
                  termination: Effect.void,
                  interrupt: Effect.void,
                };
              }),
            forkSession: () => Effect.die("Unexpected Claude fork in the adapter probe"),
            subagentLaunchToolUseId: () => Effect.succeed(null),
            // The fixture's transcripts record no subagent model.
            subagentModel: () => Effect.succeed(null),
            assertComplete: Effect.void,
          },
        });
  const run = Effect.fn("C9.adapterRun")(function* (
    cwd: string,
    previous?: OrchestrationV2ProviderThread,
  ) {
    const runtimePolicy = { cwd, runtimeMode: "full-access", interactionMode: "default" } as const;
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make(
        `provider-session:c9:${previous === undefined ? "first" : "continued"}`,
      ),
      modelSelection,
      runtimePolicy,
    });
    const providerThread =
      previous === undefined
        ? yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy })
        : yield* runtime.resumeThread({
            threadId,
            providerThread: previous,
            modelSelection,
            runtimePolicy,
          });
    const now = yield* DateTime.now;
    const ordinal = previous === undefined ? 1 : 2;
    yield* runtime.startTurn({
      threadId,
      providerThread,
      modelSelection,
      runtimePolicy,
      runId: RunId.make(`run:c9:${ordinal}`),
      runOrdinal: ordinal,
      providerTurnOrdinal: ordinal,
      nativeThreadHasTurns: previous !== undefined,
      attemptId: RunAttemptId.make(`attempt:c9:${ordinal}`),
      rootNodeId: NodeId.make(`node:c9:${ordinal}`),
      appThread: {
        id: threadId,
        projectId: ProjectId.make("project:c9"),
        title: "C9 proof",
        createdBy: "user",
        creationSource: "web",
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: previous === undefined ? null : cwd,
        activeProviderThreadId: providerThread.id,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
      message: {
        messageId: MessageId.make(`message:c9:${ordinal}`),
        text:
          previous === undefined
            ? "Read source through t3_source_read."
            : "Continue in the attached checkout.",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      },
    });
    return providerThread;
  });
  return { run, observed };
});
