import { TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2ThreadBoundedSnapshot,
  OrchestrationV2ThreadHistoryPage,
} from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { fetchEnvironmentBoundedThreadSnapshot } from "../../src/state/boundedThreadSnapshotHttp.ts";
import { v2Projection } from "../../src/state/orchestrationV2TestFixtures.ts";
import { fetchEnvironmentThreadHistoryPage } from "../../src/state/threadHistoryHttp.ts";
import { doStep } from "../../testkit/story/Actors.ts";
import * as Story from "../../testkit/story/Story.ts";

const { BOUNDED_THREAD, THREAD_HISTORY } = Story.HttpAuth;

const encodeBounded = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadBoundedSnapshot));
const encodeHistory = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadHistoryPage));

const THREAD_ID = v2Projection.thread.id;
const BOUNDED_PATH = `/api/orchestration/threads/${THREAD_ID}/bounded`;
const HISTORY_PATH = `/api/orchestration/threads/${THREAD_ID}/history`;

const moveCard = (type: "handoff_request" | "notification") => {
  const base = {
    id: TurnItemId.make("move-card"),
    threadId: THREAD_ID,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed" as const,
    title: null,
    startedAt: null,
    completedAt: v2Projection.updatedAt,
    updatedAt: v2Projection.updatedAt,
  };
  const item =
    type === "handoff_request"
      ? { ...base, type, handoffStatus: "accepted" as const, acceptedLabel: "Destination" }
      : {
          ...base,
          type,
          source: { kind: "system" as const },
          outcome: "updated" as const,
          summary: "Thread move accepted · Destination",
        };
  return {
    item,
    projected: {
      item,
      position: 0,
      visibility: "local" as const,
      sourceThreadId: base.threadId,
      sourceItemId: base.id,
    },
  };
};

describe("Spec: Jones thread move timeline reads", () => {
  it.effect.each(["handoff_request", "notification"] as const)(
    "opts in on timeline reads and still decodes a %s from the server",
    (type) => {
      const host = Story.Host.define(`env-jones-move-${type}`, {
        label: "Jones Move Box",
        httpBaseUrl: `https://jones-move-${type.replace("_", "-")}.example.test`,
      });
      const { item, projected } = moveCard(type);
      return Story.make({ name: `jones-thread-move-${type}`, hosts: [host] })(
        Story.Client.registerBearer(host),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        doStep("serve the bounded snapshot and history with a move card", (state) => {
          const served = state.host(host);
          served.setHttpHandler(BOUNDED_PATH, () =>
            Effect.succeed(
              Response.json(
                encodeBounded({
                  ...BOUNDED_THREAD,
                  projection: { ...v2Projection, turnItems: [item], visibleTurnItems: [projected] },
                }),
              ),
            ),
          );
          served.setHttpHandler(HISTORY_PATH, () =>
            Effect.succeed(Response.json(encodeHistory({ ...THREAD_HISTORY, items: [projected] }))),
          );
        }),
        doStep("read the thread timeline with move events", (state) =>
          Effect.gen(function* () {
            const prepared = yield* state.currentPrepared(host.environmentId);
            if (prepared === undefined) throw new Error("No prepared connection");
            const input = {
              prepared,
              signer: Option.none(),
              threadId: THREAD_ID,
              threadMoveEvents: true,
            };
            const snapshot = yield* fetchEnvironmentBoundedThreadSnapshot(input).pipe(
              Effect.provide(state.runtimeContext()),
            );
            const page = yield* fetchEnvironmentThreadHistoryPage({
              ...input,
              cursor: "older-page",
            }).pipe(Effect.provide(state.runtimeContext()));
            const expected = { type, id: item.id, ordinal: item.ordinal };
            expect(snapshot.projection.visibleTurnItems[0]?.item).toMatchObject(expected);
            expect(page.items[0]?.item).toMatchObject(expected);
            const reads = state
              .host(host)
              .httpRequests.filter(
                (r) => r.pathname === BOUNDED_PATH || r.pathname === HISTORY_PATH,
              );
            expect(reads.map((r) => new URL(r.url).searchParams.get("threadMoveEvents"))).toEqual([
              "1",
              "1",
            ]);
          }),
        ),
        doStep("other reads leave move events off", (state) =>
          Effect.gen(function* () {
            const prepared = yield* state.currentPrepared(host.environmentId);
            if (prepared === undefined) throw new Error("No prepared connection");
            yield* fetchEnvironmentThreadHistoryPage({
              prepared,
              signer: Option.none(),
              threadId: THREAD_ID,
              cursor: "older-page",
            }).pipe(Effect.provide(state.runtimeContext()));
            const last = state.host(host).httpRequests.at(-1);
            expect(last?.pathname).toBe(HISTORY_PATH);
            expect(new URL(last!.url).searchParams.has("threadMoveEvents")).toBe(false);
          }),
        ),
      );
    },
  );
});
