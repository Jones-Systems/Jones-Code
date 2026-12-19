import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { ThreadId } from "../baseSchemas.ts";
import {
  summarizeThreadChecklist,
  summarizeThreadChecklists,
  THREAD_CHECKLIST_DEFAULT_ID,
  ThreadChecklist,
  ThreadChecklistError,
  ThreadChecklistUpsertInput,
  threadChecklistsFromSnapshot,
} from "./threadChecklist.ts";

const decodeChecklist = Schema.decodeSync(ThreadChecklist);
const decodeUpsert = Schema.decodeSync(ThreadChecklistUpsertInput);
const encodeChecklist = Schema.encodeSync(ThreadChecklist);

describe("threadChecklist contracts", () => {
  it("decodes a valid checklist and summarizes item statuses", () => {
    const now = "2026-12-14T18:00:00.000Z";
    const checklist = decodeChecklist({
      threadId: ThreadId.make("thread-1"),
      title: "Launch checklist",
      revision: 3,
      createdAt: now,
      updatedAt: now,
      items: [
        {
          id: "item-1",
          text: "Ship migrations",
          status: "done",
          section: "Backend",
          note: null,
          position: 0,
          createdAt: now,
          updatedAt: now,
          completedAt: now,
        },
        {
          id: "item-2",
          text: "Wait for DNS propagation",
          status: "waiting",
          section: "Backend",
          note: "Checking TTL every 5m",
          position: 1,
          createdAt: now,
          updatedAt: now,
          completedAt: null,
        },
        {
          id: "item-3",
          text: "Fix flaky screenshot",
          status: "blocked",
          section: "UI",
          note: "Needs browser font",
          position: 2,
          createdAt: now,
          updatedAt: now,
          completedAt: null,
        },
        {
          id: "item-4",
          text: "Merge PR",
          status: "open",
          section: null,
          note: null,
          position: 3,
          createdAt: now,
          updatedAt: now,
          completedAt: null,
        },
      ],
    });

    expect(summarizeThreadChecklist(checklist)).toEqual({
      total: 4,
      done: 1,
      open: 1,
      waiting: 1,
      blocked: 1,
    });
    expect(summarizeThreadChecklist(null)).toEqual({
      total: 0,
      done: 0,
      open: 0,
      waiting: 0,
      blocked: 0,
    });
  });

  it("rejects blank item text and exposes structured error messages", () => {
    expect(() =>
      decodeUpsert({
        threadId: ThreadId.make("thread-1"),
        items: [{ text: "   " }],
      }),
    ).toThrow();

    const error = new ThreadChecklistError({ code: "item_not_found" });
    expect(error.message).toBe("Checklist item was not found.");
    const duplicate = new ThreadChecklistError({ code: "duplicate_item_id" });
    expect(duplicate.message).toBe("Checklist item IDs must be unique within a checklist.");
  });

  it("reads checklists stored or sent before multiple checklists as the default checklist", () => {
    const now = "2026-12-14T18:00:00.000Z";
    const legacy = decodeChecklist({
      threadId: ThreadId.make("thread-1"),
      title: "Legacy",
      revision: 1,
      createdAt: now,
      updatedAt: now,
      items: [
        {
          id: "item-1",
          text: "Done",
          status: "done",
          section: null,
          note: null,
          position: 0,
          createdAt: now,
          updatedAt: now,
          completedAt: now,
        },
      ],
    });
    expect(legacy.checklistId).toBe(THREAD_CHECKLIST_DEFAULT_ID);
    expect(legacy.items[0]!.restorePlacement).toBeUndefined();
    expect(encodeChecklist(legacy).checklistId).toBe("default");

    const second = decodeChecklist({
      ...encodeChecklist(legacy),
      checklistId: "qa",
      items: [],
    });
    // An older server sends only the single checklist; a newer one sends the whole list.
    expect(threadChecklistsFromSnapshot({ checklist: legacy })).toEqual([legacy]);
    expect(threadChecklistsFromSnapshot({ checklist: null })).toEqual([]);
    expect(
      threadChecklistsFromSnapshot({ checklist: legacy, checklists: [legacy, second] }),
    ).toEqual([legacy, second]);
    expect(summarizeThreadChecklists([legacy, second])).toEqual({
      total: 1,
      done: 1,
      open: 0,
      waiting: 0,
      blocked: 0,
    });
  });
});
