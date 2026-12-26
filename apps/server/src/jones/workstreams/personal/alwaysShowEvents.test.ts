import { assert, it } from "@effect/vitest";
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { makeJonesTablePresence } from "../../persistence/JonesTablePresence.ts";
import personalMigration from "../../persistence/Migrations/153_JonesPersonalWorkstreams.ts";
import alwaysShowMigration from "../../persistence/Migrations/195_JonesWorkstreamAlwaysShow.ts";
import {
  AlwaysShowChanged,
  clearAlwaysShowForEvents,
  setThreadAlwaysShow,
} from "./alwaysShowEvents.ts";

const settledEvent = (threadId: ThreadId): OrchestrationV2DomainEvent =>
  ({
    type: "thread.settled",
    threadId,
  }) as unknown as OrchestrationV2DomainEvent;

const deletedEvent = (threadId: ThreadId): OrchestrationV2DomainEvent =>
  ({
    type: "thread.deleted",
    threadId,
  }) as unknown as OrchestrationV2DomainEvent;

const renamedEvent = (threadId: ThreadId): OrchestrationV2DomainEvent =>
  ({
    type: "thread.updated",
    threadId,
  }) as unknown as OrchestrationV2DomainEvent;

it.effect(
  "clearAlwaysShowForEvents deletes rows on thread.settled and thread.deleted and bumps sequence",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* personalMigration;
      yield* alwaysShowMigration;
      const tables = makeJonesTablePresence(sql);
      const first = ThreadId.make("thread-1");
      const second = ThreadId.make("thread-2");
      const kept = ThreadId.make("thread-3");
      yield* sql`INSERT INTO jones_personal_workstream_always_show(thread_id, updated_at)
      VALUES (${first}, '2026-12-13T00:00:00.000Z'),
             (${second}, '2026-12-13T00:01:00.000Z'),
             (${kept}, '2026-12-13T00:02:00.000Z')`;

      const ref = { cleared: false };
      assert.equal(
        yield* clearAlwaysShowForEvents(sql, tables, [renamedEvent(first)]).pipe(
          Effect.provideService(AlwaysShowChanged, ref),
        ),
        false,
      );
      assert.equal(ref.cleared, false);

      assert.equal(
        yield* clearAlwaysShowForEvents(sql, tables, [
          settledEvent(first),
          deletedEvent(second),
        ]).pipe(Effect.provideService(AlwaysShowChanged, ref)),
        true,
      );
      assert.equal(ref.cleared, true);
      assert.deepEqual(
        yield* sql<{
          thread_id: string;
        }>`SELECT thread_id FROM jones_personal_workstream_always_show`,
        [{ thread_id: kept }],
      );
      assert.deepEqual(
        yield* sql<{
          value: string;
        }>`SELECT value FROM jones_personal_workstream_meta WHERE key='sequence'`,
        [{ value: "1" }],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("setThreadAlwaysShow un-settles a settled thread before turning always-show on", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread-settled");
    const calls: string[] = [];
    const result = yield* setThreadAlwaysShow(
      { threadId, alwaysShow: true },
      {
        getThreadSettledOverride: () => Effect.succeed("settled"),
        unsettleThread: (id, commandId) =>
          Effect.sync(() => {
            calls.push(`unsettle:${id}:${commandId}`);
            return true;
          }),
        makeCommandId: () => Effect.succeed(CommandId.make("cmd-unsettle")),
        setAlwaysShow: (input) =>
          Effect.sync(() => {
            calls.push(`set:${input.threadId}:${input.alwaysShow}`);
            return {
              alwaysShow: input.alwaysShow,
              updatedAt: "2026-12-13T00:00:00.000Z",
              sequence: 2,
            };
          }),
      },
    );
    assert.deepEqual(calls, ["unsettle:thread-settled:cmd-unsettle", "set:thread-settled:true"]);
    assert.equal(result.alwaysShow, true);

    calls.length = 0;
    yield* setThreadAlwaysShow(
      { threadId, alwaysShow: false },
      {
        getThreadSettledOverride: () => Effect.succeed("settled"),
        unsettleThread: () =>
          Effect.sync(() => {
            calls.push("unexpected-unsettle");
            return true;
          }),
        makeCommandId: () => Effect.succeed(CommandId.make("cmd-unused")),
        setAlwaysShow: (input) =>
          Effect.sync(() => {
            calls.push(`set:${input.threadId}:${input.alwaysShow}`);
            return { alwaysShow: false, updatedAt: null, sequence: 3 };
          }),
      },
    );
    assert.deepEqual(calls, ["set:thread-settled:false"]);
  }),
);
