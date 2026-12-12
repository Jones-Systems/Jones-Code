/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as ThreadMetadataReads from "../orchestration/threadMetadataReads.ts";
import * as InProcessMcp from "../../mcp/McpHttpServer.ts";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CommandId,
  MessageId,
  ThreadId,
  ProjectId,
  EnvironmentId,
  ProviderInstanceId,
  ProviderDriverKind,
  ThreadConfigurationEvidence,
  ThreadSelfConfigurationResult,
  LiveCodexServiceTierResult,
  withMessageSenderNote,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as FileSystem from "effect/FileSystem";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { McpServer, McpSchema } from "effect/ai";
import * as Replay from "effect-codex-app-server/replay";
import {
  decodeProviderReplayNdjson,
  materializeReplayTranscriptWorkspace,
} from "@t3tools/provider-testing/replayTranscript";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Codex from "../../orchestration-v2/Adapters/CodexAdapterV2.testkit.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as Worker from "../../orchestration-v2/EffectWorker.ts";
import * as Sink from "../../orchestration-v2/EventSink.ts";
import * as Harness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as Catalog from "../../provider/ProviderRegistry.ts";
import * as ThreadSearch from "../../orchestration-v2/ThreadSearch.ts";
import * as Scheduled from "../../scheduledTasks/ScheduledTaskService.ts";
import * as Peer from "../../peer/PeerForwarding.ts";
import * as Invocation from "../../mcp/McpInvocationContext.ts";
import * as Mcp from "../../mcp/McpHttpServer.ts";
import { buildCodexAdditionalContext } from "../../provider/CodexDeveloperInstructions.ts";
import * as Service from "./ThreadSelfConfiguration.ts";

const decodeEvidence = Schema.decodeUnknownEffect(ThreadConfigurationEvidence);
const decodeReceipt = Schema.decodeUnknownEffect(ThreadSelfConfigurationResult);
const decodeLiveTier = Schema.decodeUnknownEffect(LiveCodexServiceTierResult);

it.live.each(["save_only", "confirmed", "unsupported", "unconfirmed"] as const)(
  "Codex settings and turn admission: %s",
  (scenario) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("codex-self-configure");
        const threadId = ThreadId.make("codex-self-configure");
        const reached = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const initial = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-luna" };
        const live = scenario !== "save_only";
        const selection = live
          ? { ...initial, options: [{ id: "serviceTier", value: "ultrafast" }] }
          : {
              ...initial,
              model: "gpt-6-astra",
              options: [
                { id: "reasoningEffort", value: "high" },
                { id: "serviceTier", value: "priority" },
              ],
            };
        const effort = live ? undefined : "high";
        const serviceTier = live ? "ultrafast" : "priority";
        const secondText =
          scenario === "unsupported"
            ? "Continue your work"
            : "Respond with exactly: second fixture turn complete";
        const fixture = yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          return yield* fs.readFileString(
            new URL(
              "../../orchestration-v2/testkit/fixtures/queued_turn/codex_transcript.ndjson",
              import.meta.url,
            ).pathname,
          );
        }).pipe(Effect.provide(NodeServices.layer));
        const raw = JSON.parse(JSON.stringify(yield* decodeProviderReplayNdjson(fixture)));
        const [first, second] = raw.entries.filter(
          (entry: { type: string; frame?: { method?: string } }) =>
            entry.type === "expect_outbound" && entry.frame?.method === "turn/start",
        );
        const approvalPolicy = {
          granular: {
            mcp_elicitations: true,
            request_permissions: false,
            rules: false,
            sandbox_approval: false,
            skill_approval: false,
          },
        };
        first.frame.params.approvalPolicy = approvalPolicy;
        first.frame.params.additionalContext = buildCodexAdditionalContext(
          { model: initial.model },
          { browser: true, device: false, nativeSubagents: true },
        );
        first.frame.params.collaborationMode = {
          mode: "default",
          settings: {
            model: initial.model,
          },
        };
        second.frame.params = {
          ...second.frame.params,
          approvalPolicy,
          model: selection.model,
          ...(effort === undefined ? {} : { effort }),
          serviceTier,
          input: [
            {
              ...second.frame.params.input[0],
              text:
                scenario === "unsupported"
                  ? withMessageSenderNote(
                      { createdBy: "agent", creationSource: "mcp", senderThreadId: threadId },
                      secondText,
                    )
                  : secondText,
            },
          ],
          collaborationMode: {
            mode: "default",
            settings: {
              model: selection.model,
              ...(effort === undefined ? {} : { reasoning_effort: effort }),
            },
          },
        };
        second.frame.params.additionalContext = buildCodexAdditionalContext(
          { model: selection.model, ...(effort === undefined ? {} : { reasoningEffort: effort }) },
          { browser: true, device: false, nativeSubagents: true },
        );
        if (!live) {
          const threadStart = raw.entries.find(
            (entry: { type: string; label?: string }) =>
              entry.type === "emit_inbound" && entry.label === "thread/start",
          );
          const configIndex = raw.entries.findLastIndex(
            (entry: { type: string; label?: string }) =>
              entry.type === "expect_outbound" && entry.label === "config/read",
          );
          const configRead = raw.entries[configIndex];
          const configReply = raw.entries[configIndex + 1];
          const resumeId = configRead.frame.id + 1;
          // The adapter reads workspace config for both the native resume and the next turn.
          for (const entry of raw.entries.slice(configIndex + 2)) {
            if (typeof entry.frame?.id === "number") entry.frame.id += 2;
          }
          raw.entries.splice(
            configIndex + 2,
            0,
            {
              type: "expect_outbound",
              label: "thread/resume",
              frame: {
                id: resumeId,
                method: "thread/resume",
                params: {
                  threadId: second.frame.params.threadId,
                  excludeTurns: true,
                  cwd,
                  model: selection.model,
                  serviceTier,
                  // A resume carries the thread's MCP session and the effort it loads at.
                  config: {
                    "tools.update_plan.enabled": true,
                    mcp_optional_startup_grace_ms: 10000,
                    "features.concurrent_reasoning_summaries": true,
                    ...(effort === undefined ? {} : { model_reasoning_effort: effort }),
                    "shell_environment_policy.set.T3CODE_THREAD_ID": threadId,
                    "mcp_servers.t3-code": {
                      url: "http://127.0.0.1/mcp",
                      tool_timeout_sec: 3900,
                      http_headers: { Authorization: `Bearer mcp-test:${threadId}` },
                      disabled_tools: ["t3_thread_wait", "delegate_task"],
                    },
                    "mcp_servers.t3-code-direct": {
                      url: "http://127.0.0.1/mcp",
                      tool_timeout_sec: 3900,
                      http_headers: {
                        Authorization: `Bearer mcp-test:${threadId}`,
                        "t3-direct-tools": "1",
                      },
                      enabled_tools: ["t3_thread_wait", "delegate_task"],
                      omit_tools_from: ["code_mode", "deferred"],
                    },
                  },
                },
              },
            },
            {
              type: "emit_inbound",
              label: "thread/resume",
              frame: { id: resumeId, result: threadStart.frame.result },
            },
            { ...configRead, frame: { ...configRead.frame, id: resumeId + 1 } },
            { ...configReply, frame: { ...configReply.frame, id: resumeId + 1 } },
          );
        }
        if (live) {
          const index = raw.entries.findIndex(
            (entry: { label?: string }) => entry.label === "item/agentMessage/delta",
          );
          const settings = raw.entries.find(
            (entry: { label?: string }) => entry.label === "thread/settings/updated",
          );
          const id = first.frame.id + 1;
          const nativeThreadId = second.frame.params.threadId;
          for (const entry of raw.entries.slice(index)) {
            if (typeof entry.frame?.id === "number") entry.frame.id++;
          }
          raw.entries.splice(
            index,
            0,
            {
              type: "expect_outbound",
              label: "thread/settings/update",
              frame: {
                id,
                method: "thread/settings/update",
                params: { threadId: nativeThreadId, serviceTier },
              },
            },
            {
              type: "emit_inbound",
              label: "tier acknowledgement",
              frame:
                scenario === "unsupported"
                  ? { id, error: { code: -32601, message: "Method not found" } }
                  : { id, result: {} },
            },
            ...(scenario !== "confirmed"
              ? []
              : [
                  {
                    ...settings,
                    label: "tier observation",
                    frame: {
                      ...settings.frame,
                      params: {
                        ...settings.frame.params,
                        threadId: nativeThreadId,
                        threadSettings: { ...settings.frame.params.threadSettings, serviceTier },
                      },
                    },
                  },
                ]),
          );
        }
        const transcript = yield* Codex.CodexOrchestratorReplayHarness.decodeTranscript(
          materializeReplayTranscriptWorkspace(raw, cwd),
        );
        let held = false;
        const replay = yield* Replay.makeReplayDriver(transcript, {
          beforeEmitInbound: (entry) =>
            !held && entry.label === "item/agentMessage/delta"
              ? Effect.gen(function* () {
                  held = true;
                  yield* Deferred.succeed(reached, undefined);
                  yield* Deferred.await(release);
                })
              : Effect.void,
        });
        const scope: Invocation.McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:mcp-test"),
          requestNamespace: "codex-self-configure",
          thread: {
            threadId,
            providerSessionId: "mcp-test:" + threadId,
            providerInstanceId: initial.instanceId,
          },
          client: undefined,
          issuedAt: 0,
          capabilities: new Set(["orchestration"]),
        };
        const runtime = Harness.layerWithRegistryAndServices(
          { name: "codex-self-configure", runtimePolicyOverride: { cwd } },
          Codex.layer({ transcript, driver: replay }),
          { configureMcp: true },
        );
        const catalog: ServerProvider = {
          instanceId: initial.instanceId,
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          version: "synthetic",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-10-22T00:00:00.000Z",
          models: [initial, selection].map(({ model }) => ({
            slug: model,
            name: model,
            isCustom: true,
            capabilities: {
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Effort",
                  type: "select",
                  options: [{ id: "high", label: "High" }],
                },
                {
                  id: "serviceTier",
                  label: "Tier",
                  type: "select",
                  options: [
                    { id: "priority", label: "Priority" },
                    { id: "ultrafast", label: "Ultrafast" },
                  ],
                },
              ],
            },
          })),
          slashCommands: [],
          skills: [],
        };
        const providers = Layer.mock(Catalog.ProviderRegistry)({
          getProviders: Effect.succeed([catalog]),
        });
        const service = Service.layer.pipe(Layer.provide(runtime), Layer.provide(providers));
        const tools = Layer.mergeAll(
          Mcp.layerThreadToolkit,
          Mcp.layerThreadSelfConfigurationToolkit,
        ).pipe(
          Layer.provide(service),
          Layer.provide(ThreadMetadataReads.layer),
          Layer.provideMerge(InProcessMcp.layerInProcessMcpServer),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(runtime),
          Layer.provide(providers),
          Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
          Layer.provide(Layer.mock(Scheduled.ScheduledTaskService)({})),
          Layer.provide(Layer.mock(Peer.PeerForwarding)({})),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const sink = yield* Sink.EventSinkV2;
          const worker = yield* Worker.OrchestrationEffectWorkerV2;
          const server = yield* McpServer.McpServer;
          const client = McpSchema.McpServerClient.of({
            clientId: 1,
            protocolVersion: "2025-06-18",
            clientCapabilities: {},
            clientInfo: { name: "test", version: "1" },
            initializePayload: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "test", version: "1" },
            },
            getClient: Effect.die("unused"),
          });
          const call = (name: string, args: Record<string, unknown> = {}) =>
            server
              .callTool({ name, arguments: args })
              .pipe(
                Effect.provideService(Invocation.McpInvocationContext, scope),
                Effect.provideService(McpSchema.McpServerClient, client),
              );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("codex:create"),
            threadId,
            projectId: ProjectId.make("test"),
            title: "Replay fixture: queued_turn",
            modelSelection: initial,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("codex:first"),
            threadId,
            messageId: MessageId.make("codex:first"),
            text: "Respond with exactly: first fixture turn complete",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "start_immediately" },
          });
          const active = live
            ? sink.stream({ threadId }).pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "provider-turn.updated" &&
                    event.payload.status === "running" &&
                    event.payload.nativeTurnRef !== null,
                ),
                Stream.take(1),
                Stream.runDrain,
              )
            : Deferred.await(reached);
          yield* active.pipe(
            Effect.timeout("8 seconds"),
            Effect.catch(() =>
              Effect.gen(function* () {
                const state = yield* Ref.get(replay.state);
                return yield* Effect.die(state.failure ?? "Codex barrier not reached");
              }),
            ),
          );
          const before = yield* decodeEvidence(
            (yield* call("t3_thread_configure")).structuredContent,
          );
          assert.isNotNull(before.executionPrecondition);
          const receipt = yield* decodeReceipt(
            (yield* call("t3_thread_self_configure", {
              clientRequestId: "codex-save",
              modelSelection: selection,
              expectedConfigurationRevision: before.configurationRevision,
              executionPrecondition: before.executionPrecondition,
            })).structuredContent,
          );
          assert.deepEqual(receipt.freshObservation.currentExecution?.requestedSelection, initial);
          if (live) {
            const current = receipt.freshObservation.currentExecution;
            const args = {
              threadId,
              runId: current?.runId,
              attemptId: current?.attemptId,
              runtimeGeneration: current?.providerObservation?.runtimeGeneration,
              expectedConfigurationRevision: receipt.freshObservation.configurationRevision,
              serviceTier,
              onUnsupported: "queue_continuation",
            };
            assert.isString(args.runtimeGeneration);
            const stale = yield* call("t3_thread_apply_service_tier", {
              ...args,
              attemptId: "wrong-attempt",
            });
            assert.isTrue(stale.isError, JSON.stringify(stale));
            const result = yield* call("t3_thread_apply_service_tier", args);
            assert.notEqual(result.isError, true, JSON.stringify(result));
            const applied = yield* decodeLiveTier(result.structuredContent);
            assert.equal(applied.liveRequest, scenario);
            assert.equal(
              applied.providerObservedTier,
              scenario === "confirmed" ? serviceTier : null,
            );
            const retry = yield* decodeLiveTier(
              (yield* call("t3_thread_apply_service_tier", args)).structuredContent,
            );
            assert.deepEqual(retry, applied);
            const projected = yield* orchestrator.getThreadProjection(threadId);
            assert.deepEqual(projected.runs[0]?.modelSelection, initial);
            assert.equal(projected.runs[0]?.status, "running");
            if (scenario === "unsupported") {
              assert.equal(applied.rollover, "queued");
              assert.equal(projected.runs[1]?.status, "queued");
              assert.equal(projected.runs[1]?.userMessageId, applied.continuation?.messageId);
              assert.equal(
                projected.messages.find(({ id }) => id === applied.continuation?.messageId)?.text,
                "Continue your work",
              );
            } else {
              assert.isNull(applied.continuation);
              assert.lengthOf(projected.runs, 1);
            }
            if (scenario === "confirmed") {
              yield* sink.stream({ threadId }).pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "provider-thread.updated" &&
                    event.payload.runtimeIdentity?.observed.serviceTier.status === "observed" &&
                    event.payload.runtimeIdentity.observed.serviceTier.value === serviceTier &&
                    event.payload.runtimeIdentity.observed.serviceTier.sourceEvent ===
                      "thread/settings/updated",
                ),
                Stream.take(1),
                Stream.runDrain,
                Effect.timeout("5 seconds"),
              );
              const observed = yield* decodeEvidence(
                (yield* call("t3_thread_configure")).structuredContent,
              );
              assert.deepEqual(observed.currentExecution?.requestedSelection, initial);
              assert.deepEqual(
                observed.currentExecution?.providerObservation?.observed.serviceTier,
                {
                  status: "observed",
                  value: serviceTier,
                  sourceEvent: "thread/settings/updated",
                },
              );
            }
          }
          assert.notEqual((yield* call("t3_thread_organize", { action: "pin" })).isError, true);
          const done = yield* sink.stream({ threadId }).pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.ordinal === 1 &&
                event.payload.status === "completed",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(done);
          yield* worker.drain();
          const first = yield* orchestrator.getThreadProjection(threadId);
          const originalAttempts = first.attempts.filter(
            (attempt) => attempt.runId === before.executionPrecondition!.runId,
          );
          assert.lengthOf(originalAttempts, 1);
          assert.equal(originalAttempts[0]?.id, before.executionPrecondition!.attemptId);
          assert.isTrue(
            first.turnItems.some(
              (item) =>
                item.type === "assistant_message" && item.text === "first fixture turn complete",
            ),
          );
          const next = yield* sink.stream({ threadId }).pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.ordinal === 2 &&
                ["completed", "failed"].includes(event.payload.status),
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          if (scenario !== "unsupported")
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("codex:second"),
              threadId,
              messageId: MessageId.make("codex:second"),
              text: secondText,
              attachments: [],
              createdBy: "user",
              creationSource: "web",
              dispatchMode: { type: "start_immediately" },
            });
          yield* Fiber.join(next);
          yield* worker.drain();
          const replayState = yield* Ref.get(replay.state);
          assert.isNull(replayState.failure, replayState.failure?.message);
          const final = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(final.runs[1]?.status, "completed");
          assert.deepEqual(final.runs[1]?.modelSelection, selection);
          assert.equal(replayState.cursor, transcript.entries.length);
        }).pipe(Effect.provide(Layer.merge(runtime, tools)));
      }),
    ),
);
