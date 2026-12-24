// Jones coverage from the Jones version of orchestration-v2/testkit/ThreadFork.integration.test.ts, which upstream
// deleted in fe5a0bc67c. Upstream-unchanged cases moved to orchestration-v2/story; the cases
// here assert Jones behavior.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  ProviderReplayTranscript,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";

import { ClaudeOrchestratorReplayHarness } from "../../orchestration-v2/Adapters/ClaudeAdapter.testkit.ts";
import { CodexOrchestratorReplayHarness } from "../../orchestration-v2/Adapters/CodexAdapter.testkit.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { provideDeterministicTestRuntime } from "../../../testkit/DeterministicRuntime.ts";
import { runOrchestratorV2ProviderReplayScenario } from "../../../testkit/ProviderReplayHarness.ts";
import { makeCheckpointWorkspace as createCheckpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import {
  decodeProviderReplayNdjson,
  materializeReplayTranscriptWorkspace,
} from "@t3tools/provider-testing/replayTranscript";

// Upstream's allocator draws ids from SecureRandom.
const layerIdAllocator = IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom));

const CODEX_MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} as const;
const CLAUDE_MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-sonnet-4-6",
} as const;
const CLAUDE_TRANSCRIPT_PATH = `${import.meta.dirname}/../orchestration/fixtures/thread_fork_native/claude_transcript.ndjson`;
// The recorded transcripts expect these exact prompts.
const THREAD_FORK_NATIVE_SOURCE_PROMPT = "Respond with the following text: source fork seed ok";
const THREAD_FORK_NATIVE_TARGET_PROMPT = "Respond with the following text: fork native ok";

const makeCheckpointWorkspace = Effect.promise(() =>
  createCheckpointWorkspace("thread-fork", { "README.md": "# thread fork\n" }),
);

function readTranscript(transcriptPath: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(transcriptPath);
    return yield* decodeProviderReplayNdjson(text);
  });
}

function metadataString(transcript: ProviderReplayTranscript, key: string): string {
  const value = transcript.metadata?.[key];
  if (typeof value !== "string") {
    throw new Error(`Transcript ${transcript.scenario} is missing metadata string ${key}.`);
  }
  return value;
}

describe("orchestration V2 thread fork", () => {
  it.effect(
    "creates an idle app fork and resolves it with Codex native thread/fork on first dispatch",
    () =>
      Effect.gen(function* () {
        const rawTranscript = yield* readTranscript(
          `${import.meta.dirname}/../orchestration/fixtures/thread_fork_native/codex_transcript.ndjson`,
        );
        const cwd = yield* Effect.acquireRelease(makeCheckpointWorkspace, (directory) =>
          Effect.service(FileSystem.FileSystem).pipe(
            Effect.flatMap((fs) => fs.remove(directory, { recursive: true, force: true })),
            Effect.orDie,
          ),
        );
        assert.equal(rawTranscript.entries.at(-1)?.type, "runtime_exit");
        // Observe the live fork bindings before scope cleanup. Native process exit
        // correctly abandons both runtime generations and is not this scenario's boundary.
        const liveTranscript = { ...rawTranscript, entries: rawTranscript.entries.slice(0, -1) };
        const transcript = yield* CodexOrchestratorReplayHarness.decodeTranscript(
          materializeReplayTranscriptWorkspace(liveTranscript, cwd),
        );

        const materialized = yield* Effect.gen(function* () {
          const ids = yield* IdAllocator.IdAllocatorV2;
          const projectId = yield* ids.allocate.project({ fixtureName: "thread-fork-native" });
          const sourceThreadId = yield* ids.allocate.thread({
            fixtureName: "thread-fork-native-source",
            projectId,
          });
          const targetThreadId = ThreadId.make("thread-fork-native-target");

          const commands = [
            {
              type: "thread.create",
              createdBy: "user",
              creationSource: "web",
              commandId: yield* ids.allocate.command({
                fixtureName: "thread-fork-native",
                commandName: "thread-create-source",
              }),
              threadId: sourceThreadId,
              projectId,
              title: "Source thread",
              modelSelection: CODEX_MODEL_SELECTION,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
            },
            {
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: yield* ids.allocate.command({
                fixtureName: "thread-fork-native",
                commandName: "source-message",
              }),
              threadId: sourceThreadId,
              messageId: MessageId.make("message-thread-fork-native-source"),
              text: THREAD_FORK_NATIVE_SOURCE_PROMPT,
              attachments: [],
              modelSelection: CODEX_MODEL_SELECTION,
              dispatchMode: { type: "start_immediately" },
            },
            {
              type: "thread.fork",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("command-thread-fork-native"),
              sourceThreadId,
              targetThreadId,
              sourcePoint: { type: "latest_stable" },
              title: "Forked thread",
            },
            {
              type: "thread.fork",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("command-thread-fork-native"),
              sourceThreadId,
              targetThreadId,
              sourcePoint: { type: "latest_stable" },
              title: "Forked thread",
            },
            {
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: yield* ids.allocate.command({
                fixtureName: "thread-fork-native",
                commandName: "target-message",
              }),
              threadId: targetThreadId,
              messageId: MessageId.make("message-thread-fork-native-target"),
              text: THREAD_FORK_NATIVE_TARGET_PROMPT,
              attachments: [],
              modelSelection: CODEX_MODEL_SELECTION,
              dispatchMode: { type: "start_immediately" },
            },
          ] satisfies ReadonlyArray<OrchestrationV2Command>;

          return {
            sourceThreadId,
            targetThreadId,
            commands,
          };
        }).pipe(Effect.provide(layerIdAllocator), provideDeterministicTestRuntime);

        const result = yield* runOrchestratorV2ProviderReplayScenario(
          {
            name: "thread_fork_native/codex",
            transcript,
            commands: materialized.commands,
            steps: [
              { type: "dispatch", command: materialized.commands[0]!, await: true },
              { type: "advance_clock", duration: "1 millis" },
              { type: "dispatch", command: materialized.commands[1]!, await: true },
              { type: "await_thread_idle", threadId: materialized.sourceThreadId },
              { type: "dispatch", command: materialized.commands[2]!, await: true },
              { type: "dispatch", command: materialized.commands[3]!, await: true },
              { type: "dispatch", command: materialized.commands[4]!, await: true },
              { type: "await_thread_idle", threadId: materialized.targetThreadId },
            ],
            projectionThreadIds: [materialized.sourceThreadId, materialized.targetThreadId],
            runtimePolicyOverride: { cwd },
          },
          CodexOrchestratorReplayHarness,
        ).pipe(provideDeterministicTestRuntime);

        const sourceProjection = result.projections.get(materialized.sourceThreadId);
        const targetProjection = result.projections.get(materialized.targetThreadId);
        assert.isDefined(sourceProjection);
        assert.isDefined(targetProjection);
        assert.isString(sourceProjection.providerThreads[0]?.runtimeIdentity?.runtimeGeneration);
        assert.isString(targetProjection.providerThreads[0]?.runtimeIdentity?.runtimeGeneration);
        assert.notEqual(
          targetProjection.providerThreads[0]?.nativeThreadRef?.nativeId,
          sourceProjection.providerThreads[0]?.nativeThreadRef?.nativeId,
        );
        assert.equal(
          targetProjection.providerThreads[0]?.runtimeIdentity?.requested.providerInstanceId,
          targetProjection.thread.modelSelection.instanceId,
        );
        assert.equal(targetProjection.thread.lineage.parentThreadId, materialized.sourceThreadId);
        assert.equal(targetProjection.thread.lineage.relationshipToParent, "fork");
        assert.lengthOf(targetProjection.providerSessions, 1);
        assert.lengthOf(targetProjection.providerThreads, 1);
        assert.equal(
          targetProjection.providerThreads[0]?.nativeThreadRef?.nativeId,
          "native-fork-thread",
        );
        assert.equal(
          targetProjection.providerThreads[0]?.forkedFrom?.providerThreadId,
          sourceProjection.providerThreads[0]?.id,
        );

        const transfers = targetProjection.contextTransfers.filter(
          (transfer) => transfer.targetThreadId === materialized.targetThreadId,
        );
        assert.lengthOf(transfers, 1);
        assert.equal(transfers[0]?.status, "consumed");
        assert.equal(transfers[0]?.resolution?.strategy, "native_fork");
        assert.equal(transfers[0]?.targetRunId, targetProjection.runs[0]?.id);

        const transferCreatedIndex = result.domainEvents.findIndex(
          (event) => event.type === "context-transfer.created",
        );
        const targetProviderSessionIndex = result.domainEvents.findIndex(
          (event) =>
            event.threadId === materialized.targetThreadId &&
            event.type === "provider-session.updated",
        );
        const targetRunCreatedIndex = result.domainEvents.findIndex(
          (event) => event.threadId === materialized.targetThreadId && event.type === "run.created",
        );
        assert.isAtLeast(transferCreatedIndex, 0);
        assert.isAbove(targetProviderSessionIndex, transferCreatedIndex);
        assert.isAbove(
          targetProviderSessionIndex,
          targetRunCreatedIndex,
          "provider runtime state must be materialized only after the target run commits",
        );

        const forkEvents = result.domainEvents.filter(
          (event) => event.type === "context-transfer.created",
        );
        assert.lengthOf(
          forkEvents,
          1,
          "duplicate fork command must return the receipt without creating another transfer",
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "creates an idle app fork and resolves it with Claude native session fork on first dispatch",
    () =>
      Effect.gen(function* () {
        const rawTranscript = yield* readTranscript(CLAUDE_TRANSCRIPT_PATH);
        const transcript = yield* ClaudeOrchestratorReplayHarness.decodeTranscript(rawTranscript);
        const forkedNativeSessionId = metadataString(transcript, "forkedNativeSessionId");
        const cwd = yield* Effect.acquireRelease(makeCheckpointWorkspace, (directory) =>
          Effect.service(FileSystem.FileSystem).pipe(
            Effect.flatMap((fs) => fs.remove(directory, { recursive: true, force: true })),
            Effect.orDie,
          ),
        );

        const materialized = yield* Effect.gen(function* () {
          const ids = yield* IdAllocator.IdAllocatorV2;
          const projectId = yield* ids.allocate.project({ fixtureName: "thread-fork-native" });
          const sourceThreadId = yield* ids.allocate.thread({
            fixtureName: "thread-fork-native-source",
            projectId,
          });
          const targetThreadId = ThreadId.make("thread-fork-native-target");

          const commands = [
            {
              type: "thread.create",
              createdBy: "user",
              creationSource: "web",
              commandId: yield* ids.allocate.command({
                fixtureName: "thread-fork-native",
                commandName: "thread-create-source",
              }),
              threadId: sourceThreadId,
              projectId,
              title: "Source thread",
              modelSelection: CLAUDE_MODEL_SELECTION,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
            },
            {
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: yield* ids.allocate.command({
                fixtureName: "thread-fork-native",
                commandName: "source-message",
              }),
              threadId: sourceThreadId,
              messageId: MessageId.make("message-thread-fork-native-source"),
              text: THREAD_FORK_NATIVE_SOURCE_PROMPT,
              attachments: [],
              modelSelection: CLAUDE_MODEL_SELECTION,
              dispatchMode: { type: "start_immediately" },
            },
            {
              type: "thread.fork",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("command-thread-fork-native"),
              sourceThreadId,
              targetThreadId,
              sourcePoint: { type: "latest_stable" },
              title: "Forked thread",
            },
            {
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: yield* ids.allocate.command({
                fixtureName: "thread-fork-native",
                commandName: "target-message",
              }),
              threadId: targetThreadId,
              messageId: MessageId.make("message-thread-fork-native-target"),
              text: THREAD_FORK_NATIVE_TARGET_PROMPT,
              attachments: [],
              modelSelection: CLAUDE_MODEL_SELECTION,
              dispatchMode: { type: "start_immediately" },
            },
          ] satisfies ReadonlyArray<OrchestrationV2Command>;

          return {
            sourceThreadId,
            targetThreadId,
            commands,
          };
        }).pipe(Effect.provide(layerIdAllocator), provideDeterministicTestRuntime);

        const result = yield* runOrchestratorV2ProviderReplayScenario(
          {
            name: "thread_fork_native/claude",
            transcript,
            commands: materialized.commands,
            steps: [
              { type: "dispatch", command: materialized.commands[0]!, await: true },
              { type: "advance_clock", duration: "1 millis" },
              { type: "dispatch", command: materialized.commands[1]!, await: true },
              { type: "await_thread_idle", threadId: materialized.sourceThreadId },
              { type: "dispatch", command: materialized.commands[2]!, await: true },
              { type: "dispatch", command: materialized.commands[3]!, await: true },
              { type: "await_thread_idle", threadId: materialized.targetThreadId },
            ],
            projectionThreadIds: [materialized.sourceThreadId, materialized.targetThreadId],
            runtimePolicyOverride: { cwd },
          },
          ClaudeOrchestratorReplayHarness,
        ).pipe(provideDeterministicTestRuntime);

        const sourceProjection = result.projections.get(materialized.sourceThreadId);
        const targetProjection = result.projections.get(materialized.targetThreadId);
        assert.isDefined(sourceProjection);
        assert.isDefined(targetProjection);
        const nativeInitModels = transcript.entries.flatMap((entry) =>
          entry.type === "emit_inbound" &&
          Predicate.isObject(entry.frame) &&
          entry.frame.type === "system" &&
          entry.frame.subtype === "init" &&
          typeof entry.frame.model === "string"
            ? [entry.frame.model]
            : [],
        );
        assert.lengthOf(
          nativeInitModels,
          2,
          "the unchanged replay reports source and target query init models",
        );
        const sourceIdentityEvents = result.domainEvents.flatMap((event, index) =>
          event.type === "provider-thread.updated" &&
          event.threadId === materialized.sourceThreadId &&
          event.payload.id === sourceProjection.providerThreads[0]?.id
            ? [{ index, providerThread: event.payload }]
            : [],
        );
        const sourceObservation = sourceIdentityEvents.find(
          ({ providerThread }) =>
            providerThread.runtimeIdentity?.runtimeGeneration !== undefined &&
            providerThread.runtimeIdentity.observed.model.status === "observed",
        );
        assert.isDefined(
          sourceObservation,
          "the source query must bind native model evidence before fork",
        );
        if (sourceObservation === undefined) return assert.fail("Missing source query observation");
        assert.isString(sourceObservation.providerThread.runtimeIdentity?.runtimeGeneration);
        assert.equal(
          sourceObservation.providerThread.runtimeIdentity?.observed.model.status,
          "observed",
        );
        if (
          sourceObservation.providerThread.runtimeIdentity?.observed.model.status === "observed"
        ) {
          assert.equal(
            sourceObservation.providerThread.runtimeIdentity.observed.model.sourceEvent,
            "claude.system:init",
          );
          assert.equal(
            sourceObservation.providerThread.runtimeIdentity.observed.model.value,
            nativeInitModels[0],
          );
        }
        const abandonment = sourceIdentityEvents.find(
          ({ index, providerThread }) =>
            index > sourceObservation.index &&
            providerThread.runtimeIdentity !== undefined &&
            providerThread.runtimeIdentity.runtimeGeneration === undefined,
        );
        assert.isDefined(abandonment, "fork must invalidate the closed source query");
        if (abandonment === undefined) return assert.fail("Missing source query abandonment");
        const targetBindingIndex = result.domainEvents.findIndex(
          (event) =>
            event.type === "provider-thread.updated" &&
            event.threadId === materialized.targetThreadId &&
            event.payload.id === targetProjection.providerThreads[0]?.id &&
            event.payload.runtimeIdentity?.runtimeGeneration !== undefined,
        );
        assert.isAbove(
          targetBindingIndex,
          abandonment.index,
          "the source query closes before the target query binds",
        );
        const finalSourceIdentity = sourceProjection.providerThreads[0]?.runtimeIdentity;
        assert.isDefined(finalSourceIdentity);
        assert.isUndefined(finalSourceIdentity?.runtimeGeneration);
        assert.deepEqual(
          finalSourceIdentity?.requested,
          sourceObservation.providerThread.runtimeIdentity?.requested,
        );
        assert.deepEqual(
          finalSourceIdentity?.observed,
          ProviderAdapter.unobservedRuntimeIdentity(),
        );
        const targetObservedModel =
          targetProjection.providerThreads[0]?.runtimeIdentity?.observed.model;
        assert.equal(targetObservedModel?.status, "observed");
        if (targetObservedModel?.status === "observed") {
          assert.equal(targetObservedModel.sourceEvent, "claude.system:init");
          assert.equal(targetObservedModel.value, nativeInitModels[1]);
        }
        assert.isString(targetProjection.providerThreads[0]?.runtimeIdentity?.runtimeGeneration);
        assert.notEqual(
          targetProjection.providerThreads[0]?.nativeThreadRef?.nativeId,
          sourceProjection.providerThreads[0]?.nativeThreadRef?.nativeId,
        );
        assert.equal(
          targetProjection.providerThreads[0]?.runtimeIdentity?.requested.providerInstanceId,
          targetProjection.thread.modelSelection.instanceId,
        );
        assert.equal(
          targetProjection.providerThreads[0]?.nativeThreadRef?.nativeId,
          forkedNativeSessionId,
        );
        assert.equal(
          targetProjection.providerThreads[0]?.forkedFrom?.providerThreadId,
          sourceProjection.providerThreads[0]?.id,
        );
        assert.include(
          targetProjection.turnItems
            .filter((item) => item.type === "assistant_message")
            .map((item) => item.text)
            .join("\n"),
          "fork native ok",
        );

        const transfers = targetProjection.contextTransfers.filter(
          (transfer) => transfer.targetThreadId === materialized.targetThreadId,
        );
        assert.lengthOf(transfers, 1);
        assert.equal(transfers[0]?.status, "consumed");
        assert.equal(transfers[0]?.resolution?.strategy, "native_fork");
        const sourceUsage = sourceProjection.providerTurns[0]?.tokenUsage;
        assert.isDefined(sourceUsage);
        assert.deepEqual(transfers[0]?.sourceTokenUsage, sourceUsage);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
