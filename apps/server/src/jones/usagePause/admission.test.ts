import { observe } from "./Enforcement.ts";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { makePersistenceLayers } from "../../../testkit/PersistenceLayers.ts";
import {
  makeRun,
  makeMessage,
  messageUpdatedEvent,
  makeThread,
  runEvent,
  threadCreatedEvent,
  TEST_PROVIDER_INSTANCE_ID,
} from "../../../testkit/PersistenceFixtures.ts";
import * as Outbox from "../../orchestration-v2/EffectOutbox.ts";
import * as Sink from "../../orchestration-v2/EventSink.ts";
import { StartHolds } from "./admission.ts";

it.effect(
  "keeps child and scheduled starts pending without burning attempts, then releases only the selected thread",
  () =>
    Effect.gen(function* () {
      const except: RunId[] = [];
      const layer = makePersistenceLayers().layerAll.pipe(
        Layer.provide(
          Layer.succeed(StartHolds, () => [
            { instances: [TEST_PROVIDER_INSTANCE_ID], runs: null, except },
          ]),
        ),
      );
      yield* Effect.gen(function* () {
        const sink = yield* Sink.EventSinkV2;
        const outbox = yield* Outbox.EffectOutboxV2;
        const now = yield* DateTime.now;
        for (const id of ["child", "scheduled"]) {
          const threadId = ThreadId.make(id);
          const runId = RunId.make(id);
          const commandId = CommandId.make(id);
          const message = makeMessage(threadId, MessageId.make("message:" + id), now, {
            role: "user",
            runId,
            ...(id === "scheduled"
              ? {
                  scheduledTaskId: ScheduledTaskId.make("daily"),
                  creationSource: "server" as const,
                }
              : {
                  createdBy: "agent" as const,
                  creationSource: "mcp" as const,
                  senderThreadId: ThreadId.make("parent"),
                }),
          });
          yield* sink.commitCommand({
            threadId,
            commandId,
            commandType: "message.dispatch",
            acceptedAt: now,
            events: [
              threadCreatedEvent("thread:" + id, makeThread(threadId, now)),
              messageUpdatedEvent("message:" + id, message),
              runEvent(
                "run:" + id,
                "run.created",
                makeRun(threadId, runId, now, { status: "starting" }),
              ),
            ],
            effects: [{ id, threadId, commandId, request: { type: "provider-turn.start", runId } }],
          });
        }
        expect((yield* observe([])).map((r) => [r.runId, r.pending, r.owner]).sort()).toEqual([
          ["child", 1, 0],
          ["scheduled", 1, 0],
        ]);
        const claim = outbox.claimNext({ workerId: "fixture", lane: "turns" });
        expect(Option.isNone(yield* claim)).toBe(true);
        expect(Option.isNone(yield* outbox.nextClaimableAt({ lane: "turns" }))).toBe(true);
        except.push(RunId.make("scheduled"));
        expect(Option.getOrThrow(yield* claim).id).toBe("scheduled");
        expect(Option.getOrThrow(yield* outbox.get("child"))).toMatchObject({
          status: "pending",
          attemptCount: 0,
        });
        except.push(RunId.make("child"));
        expect(Option.getOrThrow(yield* claim).id).toBe("child");
      }).pipe(Effect.provide(layer));
    }),
);
