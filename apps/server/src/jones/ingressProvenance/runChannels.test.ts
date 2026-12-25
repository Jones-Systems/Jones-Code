import { assert, it } from "@effect/vitest";
import { CommandId, MessageId, RunId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { IngressProvenance } from "@t3tools/contracts/jones/ingressProvenance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  dispatch,
  harness,
  read,
  seedThread,
  send,
  threadId,
} from "../orchestration/queuedRuns.testkit.ts";
import {
  IngressProvenanceService,
  layer,
  type ResolvedRunLineage,
} from "./IngressProvenanceService.ts";
import { classifyIngressSession } from "./principal.ts";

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
