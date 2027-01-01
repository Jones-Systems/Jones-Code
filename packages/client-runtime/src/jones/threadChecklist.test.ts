import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  THREAD_CHECKLIST_DEFAULT_ID,
  ThreadChecklistError,
  type ThreadChecklist,
  type ThreadChecklistAddItemInput,
  type ThreadChecklistItem,
  type ThreadChecklistRemoveItemInput,
} from "@t3tools/contracts/jones/threadChecklist";
import { THREAD_CHECKLIST_RPC_METHODS } from "@t3tools/contracts/jones/threadChecklistRpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { EnvironmentRpcUnavailableError, RpcPermissionGuard } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";

import {
  distinctChecklistSections,
  filterThreadChecklistItems,
  groupChecklistByStatus,
  supportsEnhancedThreadChecklists,
  supportsThreadChecklistSubtasks,
  applyOptimisticThreadChecklistStatuses,
  createChecklistRowPresses,
  groupThreadChecklistItems,
  makeThreadChecklistAddItem,
  moveThreadChecklistItem,
  nextToggledChecklistStatus,
  planThreadChecklistDrop,
  removeThreadChecklistItem,
  selectThreadChecklist,
  supportsMultipleThreadChecklists,
  supportsThreadChecklists,
} from "./threadChecklist.ts";

const now = IsoDateTime.make("2026-12-14T18:00:00.000Z");

const makeItem = (
  id: string,
  status: ThreadChecklistItem["status"],
  section: string | null,
  position: number,
): ThreadChecklistItem => ({
  id,
  text: `Task ${id}`,
  status,
  section,
  note: null,
  position,
  createdAt: now,
  updatedAt: now,
  completedAt: status === "done" ? now : null,
});

describe("threadChecklist client-runtime helpers", () => {
  it("checks supportsThreadChecklists capability safely", () => {
    expect(supportsThreadChecklists(null)).toBe(false);
    expect(supportsThreadChecklists({ capabilities: { repositoryIdentity: false } })).toBe(false);
    expect(
      supportsThreadChecklists({
        capabilities: { repositoryIdentity: false, supportsThreadChecklists: true },
      }),
    ).toBe(true);
  });

  it("toggles statuses cleanly between done and open", () => {
    expect(nextToggledChecklistStatus("open")).toBe("done");
    expect(nextToggledChecklistStatus("needs_you")).toBe("done");
    expect(nextToggledChecklistStatus("waiting")).toBe("done");
    expect(nextToggledChecklistStatus("blocked")).toBe("done");
    expect(nextToggledChecklistStatus("done")).toBe("open");
  });

  it("filters and groups checklist items by section in order of first appearance", () => {
    const items = [
      makeItem("1", "done", "Backend", 0),
      makeItem("2", "waiting", "UI", 1),
      makeItem("3", "blocked", "Backend", 2),
      makeItem("4", "open", null, 3),
    ];

    expect(filterThreadChecklistItems(items, "all").map((item) => item.id)).toEqual([
      "1",
      "2",
      "3",
      "4",
    ]);
    expect(filterThreadChecklistItems(items, "open").map((item) => item.id)).toEqual(["4"]);
    expect(filterThreadChecklistItems(items, "waiting").map((item) => item.id)).toEqual(["2"]);
    expect(filterThreadChecklistItems(items, "blocked").map((item) => item.id)).toEqual(["3"]);
    const enhanced = [...items, makeItem("5", "needs_you", "UI", 4)];
    expect(filterThreadChecklistItems(enhanced, "needs_you").map((item) => item.id)).toEqual(["5"]);
    expect(
      groupChecklistByStatus(enhanced).flatMap((group) => group.items.map((item) => item.id)),
    ).toEqual(["5", "3", "4", "2", "1"]);
    expect(filterThreadChecklistItems(items, "done").map((item) => item.id)).toEqual(["1"]);

    const groups = groupThreadChecklistItems(items);
    expect(
      groups.map((group) => [group.section, group.items.map((item) => item.id), group.doneCount]),
    ).toEqual([
      ["Backend", ["1", "3"], 1],
      ["UI", ["2"], 0],
      [null, ["4"], 0],
    ]);

    expect(distinctChecklistSections(items)).toEqual(["Backend", "UI"]);
  });

  it("requires explicit enhanced support independently of multiple lists", () => {
    const capabilities = {
      repositoryIdentity: false,
      supportsThreadChecklists: true,
      supportsMultipleThreadChecklists: true,
    };
    expect(
      supportsThreadChecklistSubtasks({
        capabilities: { ...capabilities, supportsEnhancedThreadChecklists: true },
      }),
    ).toBe(false);
    expect(supportsEnhancedThreadChecklists(null)).toBe(false);
    expect(supportsEnhancedThreadChecklists({ capabilities })).toBe(false);
    expect(
      supportsEnhancedThreadChecklists({
        capabilities: { ...capabilities, supportsEnhancedThreadChecklists: true },
      }),
    ).toBe(true);
  });

  it("only reports multiple checklists when the server also supports checklists", () => {
    expect(supportsMultipleThreadChecklists(null)).toBe(false);
    expect(
      supportsMultipleThreadChecklists({
        capabilities: { repositoryIdentity: false, supportsThreadChecklists: true },
      }),
    ).toBe(false);
    expect(
      supportsMultipleThreadChecklists({
        capabilities: {
          repositoryIdentity: false,
          supportsThreadChecklists: true,
          supportsMultipleThreadChecklists: true,
        },
      }),
    ).toBe(true);
  });

  it("moves items one step within their lane and across section edges", () => {
    const items = [
      makeItem("a", "open", "Work", 0),
      makeItem("b", "open", "Work", 1),
      makeItem("c", "done", "Work", 2),
      makeItem("x", "open", "Other", 3),
      makeItem("y", "open", "Other", 4),
    ];
    const ids = (list: ReadonlyArray<ThreadChecklistItem> | null) => list?.map((item) => item.id);

    expect(ids(moveThreadChecklistItem(items, "b", -1))).toEqual(["b", "a", "c", "x", "y"]);
    // An unfinished item never steps below a done one; past the edge it joins the next section.
    const crossed = moveThreadChecklistItem(items, "b", 1);
    expect(ids(crossed)).toEqual(["a", "c", "b", "x", "y"]);
    expect(crossed?.find((item) => item.id === "b")?.section).toBe("Other");
    // A done item joins the next section's done items.
    expect(ids(moveThreadChecklistItem(items, "c", 1))).toEqual(["a", "b", "x", "y", "c"]);
    expect(moveThreadChecklistItem(items, "a", -1)).toBeNull();
    expect(moveThreadChecklistItem(items, "missing", 1)).toBeNull();
  });

  it("plans drops that join the target section and keep done items at the bottom", () => {
    const items = [
      makeItem("a", "open", "Work", 0),
      makeItem("b", "open", "Work", 1),
      makeItem("c", "done", "Work", 2),
      makeItem("x", "open", "Other", 3),
    ];
    const dropped = planThreadChecklistDrop(items, "a", "x");
    expect(dropped?.map((item) => item.id)).toEqual(["b", "c", "x", "a"]);
    expect(dropped?.find((item) => item.id === "a")?.section).toBe("Other");
    // Dragging a done item above unfinished ones settles back to the same order.
    expect(planThreadChecklistDrop(items, "c", "a")).toBeNull();
    expect(planThreadChecklistDrop(items, "a", "a")).toBeNull();
  });

  it("moves whole blocks and checks, reopens and reorders only among siblings", () => {
    const items = [
      makeItem("a", "open", "Work", 0),
      { ...makeItem("c", "open", "Work", 1), parentId: "a" },
      { ...makeItem("d", "open", "Work", 2), parentId: "a" },
      makeItem("b", "open", "Work", 3),
      makeItem("x", "open", "Next", 4),
    ];
    const ids = (list: readonly ThreadChecklistItem[] | null) => list?.map((item) => item.id);
    const checked = applyOptimisticThreadChecklistStatuses(
      items,
      new Map([
        ["a", "done"],
        ["c", "done"],
      ]),
    );
    expect(ids(checked)).toEqual(["b", "a", "d", "c", "x"]);
    expect(checked[2]?.status).toBe("open");
    expect(
      ids(
        applyOptimisticThreadChecklistStatuses(
          checked,
          new Map([
            ["c", "open"],
            ["a", "open"],
          ]),
        ),
      ),
    ).toEqual(ids(items));
    expect(ids(moveThreadChecklistItem(items, "a", 1))).toEqual(["b", "a", "c", "d", "x"]);
    expect(ids(moveThreadChecklistItem(items, "c", 1))).toEqual(["a", "d", "c", "b", "x"]);
    expect(moveThreadChecklistItem(items, "d", 1)).toBeNull();
    const dropped = planThreadChecklistDrop(items, "a", "x");
    expect(ids(dropped)).toEqual(["b", "x", "a", "c", "d"]);
    expect(dropped?.slice(2).map((item) => item.section)).toEqual(["Next", "Next", "Next"]);
    expect(planThreadChecklistDrop(items, "c", "b")).toBeNull();
  });

  it("applies pending check-offs with the server's ordering rules", () => {
    const items = [
      makeItem("a", "open", null, 0),
      makeItem("b", "open", null, 1),
      makeItem("c", "open", null, 2),
    ];
    const checked = applyOptimisticThreadChecklistStatuses(items, new Map([["a", "done"]]));
    expect(checked.map((item) => item.id)).toEqual(["b", "c", "a"]);
    expect(checked[2]!.status).toBe("done");
    const reopened = applyOptimisticThreadChecklistStatuses(checked, new Map([["a", "open"]]));
    expect(reopened.map((item) => item.id)).toEqual(["a", "b", "c"]);
    expect(applyOptimisticThreadChecklistStatuses(items, new Map([["a", "open"]]))).toBe(items);
  });

  it("selects the requested checklist and falls back to the primary one", () => {
    const checklist = (checklistId: string): ThreadChecklist => ({
      threadId: ThreadId.make("thread-1"),
      checklistId,
      title: checklistId,
      revision: 1,
      createdAt: now,
      updatedAt: now,
      items: [],
    });
    const lists = [checklist("default"), checklist("qa")];
    expect(selectThreadChecklist(lists, "qa")?.checklistId).toBe("qa");
    expect(selectThreadChecklist(lists, "gone")?.checklistId).toBe("default");
    expect(selectThreadChecklist(lists, null)?.checklistId).toBe("default");
    expect(selectThreadChecklist([], "qa")).toBeNull();
  });
});

const threadId = ThreadId.make("thread");
const environmentId = EnvironmentId.make("checklist-env");

/** Keeps items as the server does: a repeated add fails on its ID, a repeated remove on a missing one. */
const makeChecklistServer = Effect.fnUntraced(function* (ids: ReadonlyArray<string>) {
  const item = (id: string, text: string) => ({
    id,
    text,
    status: "open" as const,
    section: null,
    note: null,
    position: 0,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  });
  let replyLost = false;
  let items = ids.map((id) => item(id, `Task ${id}`));
  const checklist = (): ThreadChecklist => ({
    threadId,
    checklistId: THREAD_CHECKLIST_DEFAULT_ID,
    title: "Release steps",
    items,
    revision: 1,
    createdAt: now,
    updatedAt: now,
  });
  const session = {
    initialConfig: Effect.succeed({
      environment: { capabilities: { supportsThreadChecklists: true } },
    }),
    client: {
      [THREAD_CHECKLIST_RPC_METHODS.get]: () =>
        Effect.sync(() => ({ threadId, checklist: checklist(), checklists: [checklist()] })),
      [THREAD_CHECKLIST_RPC_METHODS.addItem]: (input: ThreadChecklistAddItemInput) =>
        Effect.gen(function* () {
          const id = input.id ?? `generated-${items.length + 1}`;
          if (items.some((entry) => entry.id === id)) {
            return yield* new ThreadChecklistError({ code: "duplicate_item_id" });
          }
          items = [...items, item(id, input.text)];
          if (!replyLost) return checklist();
          replyLost = false;
          return yield* new EnvironmentRpcUnavailableError({
            environmentId,
            message: "The reply was lost.",
          });
        }),
      [THREAD_CHECKLIST_RPC_METHODS.removeItem]: (input: ThreadChecklistRemoveItemInput) =>
        Effect.suspend(() => {
          if (!items.some((entry) => entry.id === input.itemId)) {
            return Effect.fail(new ThreadChecklistError({ code: "item_not_found" }));
          }
          items = items.filter((entry) => entry.id !== input.itemId);
          return Effect.succeed(checklist());
        }),
    },
  } as unknown as RpcSession;
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: new PrimaryConnectionTarget({
      environmentId,
      label: "Test",
      httpBaseUrl: "https://checklist.example.test",
      wsBaseUrl: "wss://checklist.example.test",
    }),
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  return {
    loseNextReply: () => {
      replyLost = true;
    },
    texts: () => items.map((entry) => entry.text),
    provide: <A, E>(
      write: Effect.Effect<A, E, EnvironmentSupervisor.EnvironmentSupervisor>,
    ): Effect.Effect<A, E> =>
      write.pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
      ),
  };
});

describe("repeated checklist writes", () => {
  it.effect("stops unsupported writes before a legacy server can discard details", () =>
    Effect.gen(function* () {
      const server = yield* makeChecklistServer([]);
      const add = makeThreadChecklistAddItem();
      for (const fields of [
        { parentId: "root" },
        { status: "needs_you" as const },
        { details: "- Check proof" },
      ]) {
        const error = yield* Effect.flip(
          add({ threadId, text: "Review", ...fields }).pipe(server.provide),
        );
        expect(error).toMatchObject({ code: "storage_unavailable" });
      }
      expect(server.texts()).toEqual([]);
      yield* add({ threadId, text: "Review", note: "- Check proof" }).pipe(server.provide);
      expect(server.texts()).toEqual(["Review"]);
    }),
  );

  it.effect("reports a second press on Remove as removed", () =>
    Effect.gen(function* () {
      const server = yield* makeChecklistServer(["1", "2"]);
      const remove = removeThreadChecklistItem({ threadId, itemId: "1" }).pipe(server.provide);
      yield* remove;
      const repeated = yield* remove;
      expect(repeated.items.map((entry) => entry.id)).toEqual(["2"]);
    }),
  );

  it.effect("adds an item once when the reply to the first try was lost", () =>
    Effect.gen(function* () {
      const server = yield* makeChecklistServer([]);
      const addItem = makeThreadChecklistAddItem();
      const add = addItem({ threadId, text: "Post the notes" }).pipe(server.provide);
      server.loseNextReply();
      yield* Effect.flip(add);
      expect(server.texts()).toEqual(["Post the notes"]);

      yield* add;
      expect(server.texts()).toEqual(["Post the notes"]);
      // A later add with the same words is a new item.
      yield* add;
      expect(server.texts()).toEqual(["Post the notes", "Post the notes"]);
    }),
  );
});

describe("presses on checklist rows", () => {
  it("drops the second half of a double press, which lands on the next item", () => {
    let time = 1_000;
    const presses = createChecklistRowPresses(() => time);
    expect(presses.accept()).toBe(true);
    time += 150;
    expect(presses.accept()).toBe(false);
    time += 400;
    expect(presses.accept()).toBe(true);
  });

  it("drops a press made as a slowly removed row leaves", () => {
    let time = 1_000;
    const presses = createChecklistRowPresses(() => time);
    presses.accept();
    time += 2_000;
    presses.rowsMoved();
    time += 50;
    expect(presses.accept()).toBe(false);
  });
});
