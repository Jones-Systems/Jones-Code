/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as ThreadMetadataReads from "../orchestration/threadMetadataReads.ts";
import * as InProcessMcp from "../../mcp/McpHttpServer.ts";
import { describe, assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CommandId,
  MessageId,
  ThreadId,
  ProjectId,
  EnvironmentId,
} from "@t3tools/contracts/baseSchemas";
import {
  ThreadConfigurationEvidence,
  ThreadSelfConfigurationResult,
  LiveCodexServiceTierResult,
} from "@t3tools/contracts/jones/threadSelfConfiguration";
import {
  withMessageSenderNote,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as FileSystem from "effect/FileSystem";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as McpServer from "effect/ai/McpServer";
import * as McpSchema from "effect/ai/McpSchema";
import * as Replay from "effect-codex-app-server/replay";
import {
  decodeProviderReplayNdjson,
  materializeReplayTranscriptWorkspace,
} from "@t3tools/provider-testing/replayTranscript";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Codex from "../../orchestration-v2/Adapters/CodexAdapter.testkit.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as Worker from "../../orchestration-v2/EffectWorker.ts";
import * as Sink from "../../orchestration-v2/EventSink.ts";
import * as Harness from "../../../testkit/ProviderReplayHarness.ts";
import * as Catalog from "../../provider/ProviderRegistry.ts";
import * as ThreadSearch from "../../orchestration-v2/ThreadSearch.ts";
import * as Scheduled from "../../scheduledTasks/ScheduledTaskService.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as Peer from "../../peer/PeerForwarding.ts";
import * as Invocation from "../../mcp/McpInvocationContext.ts";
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
              "../../../testkit/fixtures/queued_turn/codex_transcript.ndjson",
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
          // The recorded turn context predates agent feedback, which now defaults on.
          { configureMcp: true, settings: { agentFeedback: { mode: "off" } } },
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
          InProcessMcp.layerThreadToolkit,
          InProcessMcp.layerThreadSelfConfigurationToolkit,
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
          Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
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

describe("codex selection restart", () => {
  it.live(
    "persists a null-bound Codex attempt's interrupted terminal before explicit replacement",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const cwd = yield* checkpointWorkspace("codex-selection-restart");
          const read = Effect.fn("CodexSelectionRestartTest.read")(function* (name: string) {
            const fs = yield* FileSystem.FileSystem;
            return JSON.parse(
              JSON.stringify(
                yield* decodeProviderReplayNdjson(
                  yield* fs.readFileString(
                    new URL(
                      "../../../testkit/fixtures/" + name + "/codex_transcript.ndjson",
                      import.meta.url,
                    ).pathname,
                  ),
                ),
              ),
            );
          }, Effect.provide(NodeServices.layer));
          const raw = yield* read("turn_interrupt");
          const queued = yield* read("queued_turn");
          const initial = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-luna" };
          const selection = { ...initial, model: "gpt-6-astra" };
          const firstStart = raw.entries.find(
            (entry: { type: string; frame?: { method?: string } }) =>
              entry.type === "expect_outbound" && entry.frame?.method === "turn/start",
          );
          const firstText = firstStart.frame.params.input[0].text;
          const nativeThread = firstStart.frame.params.threadId;
          const title = raw.entries.find(
            (entry: { type: string; label?: string }) =>
              entry.type === "expect_outbound" && entry.label === "thread/name/set",
          ).frame.params.name;
          const startResult = raw.entries.find(
            (entry: { type: string; label?: string }) =>
              entry.type === "emit_inbound" && entry.label === "thread/start",
          ).frame.result;
          const secondIndex = queued.entries.findLastIndex(
            (entry: { type: string; label?: string }) =>
              entry.type === "expect_outbound" && entry.label === "turn/start",
          );
          const secondEntries = JSON.parse(
            JSON.stringify(queued.entries.slice(secondIndex)).replaceAll(
              queued.entries[secondIndex].frame.params.threadId,
              nativeThread,
            ),
          );
          const recordedStartId = secondEntries[0].frame.id;
          for (const entry of secondEntries) {
            if (entry.label === "turn/start" && entry.frame?.id === recordedStartId) {
              entry.frame.id = 11;
            }
          }
          const secondText = secondEntries[0].frame.params.input[0].text;
          for (const [entry, model] of [
            [firstStart, initial.model],
            [secondEntries[0], selection.model],
          ]) {
            entry.frame.params.model = model;
            entry.frame.params.collaborationMode = { mode: "default", settings: { model } };
            entry.frame.params.sandboxPolicy = { type: "dangerFullAccess" };
          }
          secondEntries[0].frame.params.effort = "medium";
          secondEntries[0].frame.params.collaborationMode.settings.reasoning_effort = "medium";
          raw.entries = raw.entries.filter(
            (entry: { type: string }) => entry.type !== "runtime_exit",
          );
          raw.entries.push(
            {
              type: "expect_outbound",
              frame: { id: 8, method: "config/read", params: { cwd, includeLayers: false } },
            },
            { type: "emit_inbound", frame: { id: 8, result: { config: {}, origins: {} } } },
            {
              type: "expect_outbound",
              label: "replacement/resume",
              frame: {
                id: 9,
                method: "thread/resume",
                params: {
                  threadId: nativeThread,
                  cwd,
                  model: selection.model,
                  excludeTurns: true,
                  // A resume loads the thread at the selected effort; a later turn/start effort is ignored.
                  config: {
                    "tools.update_plan.enabled": true,
                    mcp_optional_startup_grace_ms: 10000,
                    "features.concurrent_reasoning_summaries": true,
                    model_reasoning_effort: "medium",
                  },
                },
              },
            },
            {
              type: "emit_inbound",
              label: "replacement/resume",
              frame: { id: 9, result: startResult },
            },
            {
              type: "expect_outbound",
              label: "replacement/config",
              frame: { id: 10, method: "config/read", params: { cwd, includeLayers: false } },
            },
            {
              type: "emit_inbound",
              label: "replacement/config",
              frame: { id: 10, result: { config: {}, origins: {} } },
            },
            ...secondEntries,
          );
          const transcript = yield* Codex.CodexOrchestratorReplayHarness.decodeTranscript(
            materializeReplayTranscriptWorkspace(raw, cwd),
          );
          const reached = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          let beforeReplacement: Effect.Effect<void> = Effect.void;
          const replay = yield* Replay.makeReplayDriver(transcript, {
            beforeEmitInbound: (entry) =>
              entry.label === "account/updated"
                ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release)))
                : entry.label === "replacement/resume"
                  ? beforeReplacement
                  : Effect.void,
          });
          const threadId = ThreadId.make("codex-selection-restart");
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* Worker.OrchestrationEffectWorkerV2;
            const failMilestone = Effect.fn("CodexSelectionRestartTest.failMilestone")(function* (
              milestone: string,
              message: string,
            ) {
              const state = yield* Ref.get(replay.state);
              const projection = yield* orchestrator.getThreadProjection(threadId);
              const next = transcript.entries[state.cursor];
              const frame = next && "frame" in next ? next.frame : undefined;
              const scalar = (value: unknown) =>
                typeof value === "string"
                  ? value.slice(0, 160)
                  : typeof value === "number"
                    ? value
                    : null;
              const record = (value: unknown): Record<string, unknown> =>
                typeof value === "object" && value !== null && !Array.isArray(value)
                  ? (value as Record<string, unknown>)
                  : {};
              const field = (value: unknown, key: string) => {
                const object = record(value);
                return {
                  present: Object.hasOwn(object, key),
                  defined: object[key] !== undefined,
                  type: object[key] === null ? "null" : typeof object[key],
                  value: scalar(object[key]),
                };
              };
              const protocolFrame = (value: unknown) => {
                const object = record(value);
                const params = record(object.params);
                const collaboration = record(params.collaborationMode);
                const settings = record(collaboration.settings);
                const keys = Object.keys(params).sort();
                return {
                  id: field(object, "id"),
                  method: field(object, "method"),
                  params: {
                    keys: keys.slice(0, 32).map((key) => key.slice(0, 160)),
                    keysTruncated: keys.length > 32,
                    model: field(params, "model"),
                    effort: field(params, "effort"),
                    serviceTier: field(params, "serviceTier"),
                    threadId: field(params, "threadId"),
                    approvalPolicy: field(params, "approvalPolicy"),
                    approvalsReviewer: field(params, "approvalsReviewer"),
                    sandboxPolicy: { type: field(params.sandboxPolicy, "type") },
                    summary: field(params, "summary"),
                    collaborationMode: {
                      mode: field(collaboration, "mode"),
                      settings: {
                        model: field(settings, "model"),
                        reasoning_effort: field(settings, "reasoning_effort"),
                      },
                    },
                  },
                };
              };
              // Frame-mismatch messages embed full requests; expose only allowlisted protocol fields.
              const failureMessage =
                state.failure?._tag === "CodexAppServerReplayFrameMismatchError"
                  ? "Outbound Codex app-server frame did not match the replay entry."
                  : state.failure?.message;
              return yield* Effect.die(
                JSON.stringify({
                  milestone,
                  failure: {
                    tag: state.failure?._tag ?? "MilestoneNotReached",
                    message: (failureMessage ?? message).slice(0, 256),
                  },
                  mismatch:
                    state.failure?._tag === "CodexAppServerReplayFrameMismatchError"
                      ? {
                          expected: protocolFrame(state.failure.expected),
                          actual: protocolFrame(state.failure.actual),
                        }
                      : null,
                  cursor: state.cursor,
                  next: next
                    ? {
                        type: next.type,
                        label: "label" in next ? scalar(next.label) : null,
                        method:
                          typeof frame === "object" && frame !== null && "method" in frame
                            ? scalar(frame.method)
                            : null,
                        id:
                          typeof frame === "object" && frame !== null && "id" in frame
                            ? scalar(frame.id)
                            : null,
                      }
                    : null,
                  runs: projection.runs.slice(0, 8).map((run) => ({
                    id: scalar(run.id),
                    status: run.status,
                  })),
                  attempts: projection.attempts.slice(0, 8).map((attempt) => ({
                    id: scalar(attempt.id),
                    runId: scalar(attempt.runId),
                    providerTurnId: scalar(attempt.providerTurnId),
                    status: attempt.status,
                  })),
                  providerTurns: projection.providerTurns.slice(0, 8).map((turn) => ({
                    id: scalar(turn.id),
                    runAttemptId: scalar(turn.runAttemptId),
                    status: turn.status,
                  })),
                  checkpoints: projection.checkpoints.slice(0, 8).map((checkpoint) => ({
                    runId: scalar(checkpoint.runId),
                    status: checkpoint.status,
                  })),
                }),
              );
            });
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("restart:create"),
              threadId,
              projectId: ProjectId.make("test"),
              title,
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
              commandId: CommandId.make("restart:first"),
              threadId,
              messageId: MessageId.make("restart:first"),
              text: firstText,
              attachments: [],
              createdBy: "user",
              creationSource: "web",
              dispatchMode: { type: "start_immediately" },
            });
            yield* Deferred.await(reached).pipe(
              Effect.timeout("8 seconds"),
              Effect.catch(() =>
                failMilestone("account-barrier", "Codex running barrier not reached"),
              ),
            );
            const sink = yield* Sink.EventSinkV2;
            const awaitProjection = Effect.fn("CodexSelectionRestartTest.awaitProjection")(
              function* (
                milestone: "running" | "final",
                ready: (projection: OrchestrationV2ThreadProjection) => boolean,
              ) {
                const readProjection = Effect.gen(function* () {
                  if (milestone === "final") {
                    const state = yield* Ref.get(replay.state);
                    if (state.failure)
                      return yield* failMilestone(milestone, "Codex replay failed");
                  }
                  return yield* orchestrator.getThreadProjection(threadId);
                });
                const afterSequence = yield* sink.latestSequence();
                const current = yield* readProjection;
                if (ready(current)) return current;
                const [projection] = yield* sink.stream({ threadId, afterSequence }).pipe(
                  Stream.mapEffect(() => readProjection),
                  Stream.filter(ready),
                  Stream.take(1),
                  Stream.runCollect,
                );
                if (projection === undefined)
                  return yield* failMilestone(
                    milestone,
                    "Codex projection stream ended before its milestone",
                  );
                return projection;
              },
            );
            const before = yield* awaitProjection("running", (projection) =>
              projection.providerTurns.some((turn) => turn.status === "running"),
            ).pipe(
              Effect.timeout("5 seconds"),
              Effect.catchTags({
                TimeoutError: () =>
                  failMilestone("running", "Running projection deadline exceeded"),
              }),
            );
            const oldAttempt = before.attempts[0]!;
            const oldTurn = before.providerTurns.find(
              (turn) => turn.runAttemptId === oldAttempt.id,
            )!;
            assert.isNull(oldAttempt.providerTurnId);
            assert.isNull(oldAttempt.providerSettlement ?? null);
            assert.equal(oldTurn.status, "running");
            let replacementObserved = 0;
            beforeReplacement = Effect.gen(function* () {
              const projection = yield* orchestrator.getThreadProjection(threadId);
              const retired = projection.attempts.find((attempt) => attempt.id === oldAttempt.id)!;
              assert.equal(retired.providerTurnId, oldTurn.id);
              assert.isNull(
                retired.providerSettlement ?? null,
                "supersession does not fabricate attempt settlement",
              );
              assert.equal(
                projection.providerTurns.find((turn) => turn.id === oldTurn.id)?.status,
                "interrupted",
              );
              replacementObserved++;
            }).pipe(Effect.orDie);
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("restart:second"),
              threadId,
              messageId: MessageId.make("restart:second"),
              text: secondText,
              attachments: [],
              createdBy: "user",
              creationSource: "web",
              modelSelection: selection,
              dispatchMode: { type: "restart_active", targetRunId: before.runs[0]!.id },
            });
            yield* Deferred.succeed(release, undefined);
            yield* worker.drain().pipe(
              Effect.timeout("8 seconds"),
              Effect.catch(() =>
                failMilestone("worker-drain", "Codex worker drain deadline exceeded"),
              ),
            );
            const final = yield* awaitProjection(
              "final",
              (projection) =>
                projection.runs[0]?.status === "completed" &&
                projection.checkpoints.some((checkpoint) => checkpoint.status === "ready"),
            ).pipe(
              Effect.timeout("8 seconds"),
              Effect.catchTags({
                TimeoutError: () => failMilestone("final", "Final projection deadline exceeded"),
              }),
            );
            const state = yield* Ref.get(replay.state);
            assert.isNull(state.failure, state.failure?.message);
            assert.equal(replacementObserved, 1);
            assert.lengthOf(final.attempts, 2);
            assert.equal(final.attempts[0]?.status, "superseded");
            const successor = final.attempts.find((attempt) => attempt.id !== oldAttempt.id)!;
            assert.equal(successor.status, "completed");
            assert.deepEqual(final.runs[0]?.modelSelection, selection);
            assert.isTrue(
              final.checkpoints.some(
                (checkpoint) =>
                  checkpoint.runId === successor.runId && checkpoint.status === "ready",
              ),
            );
            assert.equal(state.cursor, transcript.entries.length);
          }).pipe(
            Effect.provide(
              Harness.layerWithRegistry(
                { name: "codex-selection-restart", runtimePolicyOverride: { cwd } },
                Codex.layer({ transcript, driver: replay }),
              ),
            ),
          );
        }),
      ),
  );
});
