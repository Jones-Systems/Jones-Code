import { guardHoldBatchView } from "@t3tools/client-runtime/jones/attention-notifications";
import {
  EnvironmentId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { AttentionInboxItem } from "@t3tools/contracts/jones/attentionInbox";
import type { DestructiveGuardHold } from "@t3tools/contracts/jones/destructiveGuardHold";
import { describe, expect, it } from "vite-plus/test";

import { formatAskedAt } from "./askedAt";
import {
  attentionKeysOf,
  deriveAttentionEntries,
  deriveInboxEntries,
  deriveInputEntries,
  inboxIsAwaited,
  orderAttentionEntries,
  selectAttentionEntry,
  visibleAttentionEntries,
  type AttentionEntry,
  type AttentionThreadInput,
  type InboxEntryContext,
  type InboxThreadContext,
} from "./attentionStack";

const env = EnvironmentId.make("env-1");
const project = ProjectId.make("project-1");

/** Thread ids as plain strings, so expectations can name them without brands. */
function threadIds(entries: ReadonlyArray<AttentionEntry>): string[] {
  return entries.flatMap((entry) => (entry.threadId === null ? [] : [String(entry.threadId)]));
}

function thread(
  overrides: Omit<Partial<AttentionThreadInput>, "threadId"> & { threadId: string },
): AttentionThreadInput {
  const { threadId, ...rest } = overrides;
  return {
    environmentId: env,
    threadId: ThreadId.make(threadId),
    title: `Thread ${threadId}`,
    projectId: project,
    request: "input",
    requestId: `request-${threadId}`,
    waitingSince: "2026-12-01T10:00:00.000Z",
    archived: false,
    snoozed: false,
    ...rest,
  };
}

function input(threadId: string, waitingSince: string | null = "2026-12-01T10:00:00.000Z") {
  const [entry] = deriveInputEntries([thread({ threadId, waitingSince })]);
  if (entry === undefined) throw new Error("expected an entry");
  return entry;
}

function destructive(id: string, waitingSince = "2026-12-01T12:00:00.000Z"): AttentionEntry {
  return {
    kind: "destructive",
    key: `${env}:destructive-${id}`,
    environmentId: env,
    threadId: ThreadId.make(`thread-${id}`),
    requestId: `destructive-${id}`,
    title: `Delete ${id}`,
    projectId: project,
    waitingSince,
    batch: {
      id: `batch-${id}`,
      shortTitle: `Delete ${id}`,
      origin: { kind: "manual", device: "MacBook" },
      items: [],
    },
  };
}

describe("deriveInputEntries", () => {
  it("keys an entry by environment and request, so it can be hidden by request", () => {
    const [entry] = deriveInputEntries([thread({ threadId: "a", requestId: "req-9" })]);
    expect(entry).toMatchObject({
      kind: "input",
      key: "env-1:req-9",
      threadId: "a",
      requestId: "req-9",
      title: "Thread a",
    });
  });

  it("leaves out approvals, threads that are not blocked, archived and snoozed threads", () => {
    const entries = deriveInputEntries([
      thread({ threadId: "approval", request: "approval" }),
      thread({ threadId: "idle", request: null, requestId: null }),
      thread({ threadId: "archived", archived: true }),
      thread({ threadId: "snoozed", snoozed: true }),
      thread({ threadId: "ok" }),
    ]);
    expect(threadIds(entries)).toEqual(["ok"]);
  });

  it("leaves out a question that has no id of its own, which cannot be answered by id", () => {
    expect(deriveInputEntries([thread({ threadId: "sub", requestId: null })])).toEqual([]);
  });
});

describe("orderAttentionEntries", () => {
  it("puts destructive holds first, then the longest waiting", () => {
    const ordered = orderAttentionEntries([
      input("late", "2026-12-01T11:00:00.000Z"),
      destructive("hold"),
      input("early", "2026-12-01T09:00:00.000Z"),
    ]);
    expect(threadIds(ordered)).toEqual(["thread-hold", "early", "late"]);
  });

  it("keeps arrival order for equal waits and unknown waits", () => {
    const ordered = orderAttentionEntries([input("a", null), input("b", null), input("c", null)]);
    expect(threadIds(ordered)).toEqual(["a", "b", "c"]);
  });

  it("does not change the list it is given", () => {
    const entries = [
      input("b", "2026-12-01T11:00:00.000Z"),
      input("a", "2026-12-01T09:00:00.000Z"),
    ];
    orderAttentionEntries(entries);
    expect(threadIds(entries)).toEqual(["b", "a"]);
  });
});

describe("visibleAttentionEntries", () => {
  const entries = [input("a"), input("b"), input("c")];
  const base = {
    entries,
    dismissedKeys: new Set<string>(),
    activeThread: null,
    leaseOf: () => undefined,
  } as const;

  it("shows everything waiting in the dock by default", () => {
    expect(visibleAttentionEntries({ ...base, surface: "dock" })).toHaveLength(3);
  });

  it("hides what the user hid, without touching the others", () => {
    const visible = visibleAttentionEntries({
      ...base,
      surface: "dock",
      dismissedKeys: new Set(["env-1:request-b"]),
    });
    expect(threadIds(visible)).toEqual(["a", "c"]);
  });

  it("leaves out the open thread's own question, which its inline composer already asks", () => {
    const visible = visibleAttentionEntries({
      ...base,
      surface: "dock",
      activeThread: { environmentId: "env-1", threadId: "b" },
    });
    expect(threadIds(visible)).toEqual(["a", "c"]);
  });

  it("does not treat the same thread id in another environment as the open thread", () => {
    const visible = visibleAttentionEntries({
      ...base,
      surface: "dock",
      activeThread: { environmentId: "env-2", threadId: "b" },
    });
    expect(visible).toHaveLength(3);
  });

  it("moves popped-out requests from the dock to the pop-out", () => {
    const leaseOf = (entry: AttentionEntry) =>
      entry.requestId === "request-b" ? ("popout" as const) : ("dock" as const);
    expect(threadIds(visibleAttentionEntries({ ...base, leaseOf, surface: "dock" }))).toEqual([
      "a",
      "c",
    ]);
    expect(threadIds(visibleAttentionEntries({ ...base, leaseOf, surface: "popout" }))).toEqual([
      "b",
    ]);
  });

  it("shows a popped-out request in the pop-out even for the open thread, and even if hidden", () => {
    const visible = visibleAttentionEntries({
      ...base,
      surface: "popout",
      leaseOf: () => "popout",
      activeThread: { environmentId: "env-1", threadId: "a" },
      dismissedKeys: new Set(["env-1:request-a"]),
    });
    expect(threadIds(visible)).toEqual(["a", "b", "c"]);
  });

  it("hides a destructive hold only when asked, like any other entry", () => {
    const hold = destructive("x");
    expect(
      visibleAttentionEntries({ ...base, entries: [hold, ...entries], surface: "dock" })[0],
    ).toBe(hold);
    expect(
      visibleAttentionEntries({
        ...base,
        entries: [hold, ...entries],
        surface: "dock",
        dismissedKeys: new Set([hold.key]),
      }).some((entry) => entry.kind === "destructive"),
    ).toBe(false);
  });
});

describe("selectAttentionEntry", () => {
  const a = input("a", "2026-12-01T09:00:00.000Z");
  const b = input("b", "2026-12-01T10:00:00.000Z");
  const c = input("c", "2026-12-01T11:00:00.000Z");
  const d = input("d", "2026-12-01T12:00:00.000Z");
  const entries = [a, b];

  it("keeps the preferred entry while it is waiting", () => {
    expect(selectAttentionEntry(entries, b.key, entries)?.threadId).toBe("b");
  });

  it("starts at the first entry when none is chosen or the prior key is unknown", () => {
    expect(selectAttentionEntry(entries, "env-1:request-gone", entries)?.threadId).toBe("a");
    expect(selectAttentionEntry(entries, null)?.threadId).toBe("a");
  });

  it("advances to the next newer entry when the shown one leaves, keeping skipped earlier entries skipped", () => {
    expect(selectAttentionEntry([a, c, d], b.key, [a, b, c, d])?.threadId).toBe("c");
    expect(selectAttentionEntry([a, d], b.key, [a, b, c, d])?.threadId).toBe("d");
  });

  it("falls back to the most recent prior entry only when no newer entry remains", () => {
    expect(selectAttentionEntry([a, b], c.key, [a, b, c])?.threadId).toBe("b");
    expect(selectAttentionEntry([a, b], d.key, [a, b, c, d])?.threadId).toBe("b");
  });

  it("moves to a newly arrived newer entry when the last entry leaves, and otherwise to the most recent prior one", () => {
    const newer = input("e", "2026-12-01T13:00:00.000Z");
    const hold = destructive("hold", "2026-12-01T13:00:00.000Z");
    expect(selectAttentionEntry([a, newer], b.key, [a, b])?.threadId).toBe("e");
    expect(selectAttentionEntry([hold, a], b.key, [a, b])?.threadId).toBe("a");
  });

  it("is empty when nothing waits", () => {
    expect(selectAttentionEntry([], a.key, entries)).toBeNull();
  });
});

describe("attentionKeysOf", () => {
  it("collects entry keys", () => {
    expect(attentionKeysOf([input("a"), input("b")])).toEqual(
      new Set(["env-1:request-a", "env-1:request-b"]),
    );
  });
});

describe("visibleAttentionEntries with guard holds", () => {
  it("leaves the open thread's hold inline unless explicitly popped out", () => {
    const hold = destructive("open");
    const visible = visibleAttentionEntries({
      entries: [input("a"), hold],
      dismissedKeys: new Set(),
      activeThread: { environmentId: "env-1", threadId: "thread-open" },
      leaseOf: () => undefined,
      surface: "dock",
    });
    expect(visible).toEqual([input("a")]);
    expect(
      visibleAttentionEntries({
        entries: [hold],
        dismissedKeys: new Set([hold.key]),
        activeThread: { environmentId: "env-1", threadId: "thread-open" },
        leaseOf: () => "popout",
        surface: "popout",
      }),
    ).toEqual([hold]);
  });
});

function inboxQuestion(id: string, createdAt: string, env = envId): AttentionInboxItem {
  return {
    environmentId: env,
    kind: "user_input",
    itemId: id,
    threadId: ThreadId.make(`thread-${id}`),
    threadTitle: `Server title ${id}`,
    projectId: project,
    createdAt,
    requestId: RuntimeRequestId.make(id),
    questionCount: 1,
  };
}

function inboxHold(id: string, revision = 1, env = envId): AttentionInboxItem {
  const hold = {
    holdId: id,
    revision,
    environmentId: env,
    threadId: ThreadId.make(`thread-${id}`),
    status: "pending",
    createdAt: "2026-12-06T12:00:00.000Z",
    expiresAt: "2026-12-06T13:00:00.000Z",
    origin: { channel: "interactive_ui", originLabel: "MacBook", isVoice: false },
    items: [
      {
        itemId: "caches",
        effectDigest: "a".repeat(64),
        title: "Delete caches",
        shortExplanation: "Build caches only.",
        reversibility: "recoverable",
      },
    ],
  } as unknown as DestructiveGuardHold;
  return {
    environmentId: env,
    kind: "guard_hold",
    itemId: id,
    threadId: hold.threadId,
    threadTitle: `Server title ${id}`,
    projectId: project,
    createdAt: hold.createdAt,
    hold,
  };
}

function startFailure(id: string, createdAt = "2026-12-06T10:00:00.000Z"): AttentionInboxItem {
  return {
    environmentId: envId,
    kind: "start_failure",
    itemId: `run-${id}`,
    threadId: ThreadId.make(`thread-${id}`),
    threadTitle: `Server title ${id}`,
    projectId: project,
    createdAt,
    runId: RunId.make(`run-${id}`),
    delivery: "not_sent",
    reason: "Codex is not signed in.",
  };
}

const envId = env;

function context(overrides: Partial<InboxEntryContext> = {}): InboxEntryContext {
  return {
    threadOf: () => undefined,
    untitled: "Untitled thread",
    acceptsGuardHolds: () => true,
    holdOf: (_key, hold) => hold,
    batchOf: (hold) => guardHoldBatchView(hold),
    ...overrides,
  };
}

describe("deriveInboxEntries", () => {
  it("turns server questions and guard holds into entries keyed like the shell ones", () => {
    const entries = deriveInboxEntries(
      [inboxHold("hold-1"), inboxQuestion("q1", "2026-12-06T09:00:00.000Z")],
      context(),
    );
    expect(entries).toMatchObject([
      {
        kind: "destructive",
        key: "env-1:hold-1",
        requestId: "hold-1",
        title: "Server title hold-1",
      },
      { kind: "input", key: "env-1:q1", requestId: "q1", waitingSince: "2026-12-06T09:00:00.000Z" },
    ]);
    const hold = entries[0];
    expect(hold?.kind === "destructive" ? hold.batch.items.map((item) => item.id) : []).toEqual([
      "caches",
    ]);
    expect(hold?.kind === "destructive" ? hold.hold?.revision : null).toBe(1);
  });

  it("prefers the thread's own title, and leaves out archived threads and snoozed questions", () => {
    const threads: Record<string, InboxThreadContext> = {
      "thread-q1": { title: "Local title", projectId: project, archived: false, snoozed: false },
      "thread-q2": { title: "Archived", projectId: project, archived: true, snoozed: false },
      "thread-q3": { title: "Snoozed", projectId: project, archived: false, snoozed: true },
      "thread-hold-1": {
        title: "Snoozed hold",
        projectId: project,
        archived: false,
        snoozed: true,
      },
    };
    const entries = deriveInboxEntries(
      [
        inboxHold("hold-1"),
        inboxQuestion("q1", "2026-12-06T09:00:00.000Z"),
        inboxQuestion("q2", "2026-12-06T09:00:00.000Z"),
        inboxQuestion("q3", "2026-12-06T09:00:00.000Z"),
      ],
      context({ threadOf: (_env, threadId) => threads[threadId] }),
    );
    expect(entries.map((entry) => [entry.key, entry.title])).toEqual([
      ["env-1:hold-1", "Snoozed hold"],
      ["env-1:q1", "Local title"],
    ]);
  });

  it("leaves out holds from an environment without guard holds, and holds answered here", () => {
    const items = [inboxHold("hold-1"), inboxHold("hold-2")];
    expect(deriveInboxEntries(items, context({ acceptsGuardHolds: () => false }))).toEqual([]);
    const entries = deriveInboxEntries(
      items,
      context({ holdOf: (key, hold) => (key === "env-1:hold-1" ? null : hold) }),
    );
    expect(entries.map((entry) => entry.key)).toEqual(["env-1:hold-2"]);
  });

  it("shows a newer reloaded copy of a hold in place of the inbox's", () => {
    const newer = { ...(inboxHold("hold-1", 4) as { hold: DestructiveGuardHold }).hold };
    const [entry] = deriveInboxEntries([inboxHold("hold-1", 2)], context({ holdOf: () => newer }));
    expect(entry?.kind === "destructive" ? entry.hold?.revision : null).toBe(4);
  });

  it("lists an answer that did not start until it is dismissed, away from its own open thread", () => {
    const entries = deriveInboxEntries([startFailure("a")], context());
    expect(entries).toMatchObject([
      {
        kind: "start_failure",
        key: "env-1:run-a",
        requestId: "run-a",
        threadId: "thread-a",
        title: "Server title a",
        waitingSince: "2026-12-06T10:00:00.000Z",
        delivery: "not_sent",
        reason: "Codex is not signed in.",
      },
    ]);
    const visible = (dismissed: ReadonlyArray<string>, openThread: string | null) =>
      visibleAttentionEntries({
        entries,
        dismissedKeys: new Set(dismissed),
        activeThread: openThread === null ? null : { environmentId: "env-1", threadId: openThread },
        leaseOf: () => undefined,
        surface: "dock",
      });
    expect(visible([], "another")).toEqual(entries);
    expect(visible([], "thread-a")).toEqual([]);
    expect(visible(["env-1:run-a"], null)).toEqual([]);
  });

  it("leaves out an answer that did not start while its thread is snoozed or archived", () => {
    for (const state of [{ snoozed: true }, { archived: true }]) {
      const thread = { title: "T", projectId: project, archived: false, snoozed: false, ...state };
      expect(deriveInboxEntries([startFailure("a")], context({ threadOf: () => thread }))).toEqual(
        [],
      );
    }
  });

  it("leaves tool approvals and secret requests to their own surfaces", () => {
    const approval = {
      ...inboxQuestion("a1", "2026-12-06T09:00:00.000Z"),
      kind: "tool_approval",
      requestKind: "command",
      summary: "Run rm",
    } as unknown as AttentionInboxItem;
    const secret = {
      ...inboxQuestion("s1", "2026-12-06T09:00:00.000Z"),
      kind: "secret_request",
      turnItemId: "s1",
      label: "Token",
    } as unknown as AttentionInboxItem;
    expect(deriveInboxEntries([approval, secret], context())).toEqual([]);
  });
});

describe("deriveAttentionEntries", () => {
  const other = EnvironmentId.make("env-2");

  it("reads an environment with an inbox from it, and falls back to shells everywhere else", () => {
    const entries = deriveAttentionEntries({
      threads: [
        // env-1 has an inbox, so its shells are not read for questions.
        thread({ threadId: "shell-1", requestId: "shell-req-1" }),
        thread({ threadId: "shell-2", requestId: "shell-req-2", environmentId: other }),
      ],
      inboxes: new Map([
        ["env-1", { items: [inboxQuestion("q1", "2026-12-06T09:00:00.000Z"), inboxHold("h1")] }],
      ]),
      context: context(),
    });
    expect(entries.map((entry) => entry.key).toSorted()).toEqual([
      "env-1:h1",
      "env-1:q1",
      "env-2:shell-req-2",
    ]);
  });

  it("uses shells alone when no environment offers an inbox (an older server)", () => {
    const entries = deriveAttentionEntries({
      threads: [thread({ threadId: "a" }), thread({ threadId: "b", request: "approval" })],
      inboxes: new Map(),
      context: context(),
    });
    expect(threadIds(entries)).toEqual(["a"]);
  });

  it("orders an answer that did not start among the questions by how long it has waited", () => {
    const entries = orderAttentionEntries(
      deriveInboxEntries(
        [
          inboxQuestion("late", "2026-12-06T11:00:00.000Z"),
          startFailure("a"),
          inboxQuestion("early", "2026-12-06T09:00:00.000Z"),
          inboxHold("h1"),
        ],
        context(),
      ),
    );
    expect(entries.map((entry) => entry.key)).toEqual([
      "env-1:h1",
      "env-1:early",
      "env-1:run-a",
      "env-1:late",
    ]);
  });

  it("orders guard holds first alongside the questions of every environment", () => {
    const entries = orderAttentionEntries(
      deriveAttentionEntries({
        threads: [
          thread({
            threadId: "old",
            environmentId: other,
            requestId: "old",
            waitingSince: "2026-12-06T08:00:00.000Z",
          }),
        ],
        inboxes: new Map([
          ["env-1", { items: [inboxQuestion("q1", "2026-12-06T09:00:00.000Z"), inboxHold("h1")] }],
        ]),
        context: context(),
      }),
    );
    expect(entries.map((entry) => [entry.kind, entry.key])).toEqual([
      ["destructive", "env-1:h1"],
      ["input", "env-2:old"],
      ["input", "env-1:q1"],
    ]);
  });
});

describe("inboxIsAwaited", () => {
  const environment = { connected: true, offersInbox: true, hasInbox: false };

  it("waits for a missing inbox until the server is known not to offer one", () => {
    expect(inboxIsAwaited(environment)).toBe(true);
    expect(inboxIsAwaited({ ...environment, offersInbox: undefined })).toBe(true);
    expect(inboxIsAwaited({ ...environment, connected: false })).toBe(true);
    expect(inboxIsAwaited({ ...environment, connected: false, offersInbox: false })).toBe(true);
    expect(inboxIsAwaited({ ...environment, hasInbox: true })).toBe(false);
    expect(inboxIsAwaited({ ...environment, offersInbox: false })).toBe(false);
  });
});

describe("formatAskedAt", () => {
  // Local wall-clock times, so the calendar day is the reader's in any host zone.
  const at = (...parts: [number, number, number, number, number]) => new Date(...parts);
  const now = at(2026, 11, 25, 9, 30).getTime();
  const asked = (date: Date, format: "12-hour" | "24-hour" = "12-hour") =>
    formatAskedAt(date.toISOString(), format, now).replaceAll("\u202f", " ");

  it("shows only the time for the whole of the current local day", () => {
    expect(asked(at(2026, 11, 25, 0, 1))).toBe("12:01 AM");
    expect(asked(at(2026, 11, 25, 23, 59))).toBe("11:59 PM");
  });

  it("adds the date on any other day, yesterday included", () => {
    expect(asked(at(2026, 11, 24, 23, 59))).toBe("Dec 24, 11:59 PM");
    expect(asked(at(2026, 11, 11, 15, 42))).toBe("Dec 11, 3:42 PM");
  });

  it("adds the year only when it is not the current one", () => {
    expect(asked(at(2026, 0, 1, 15, 42))).toBe("Jan 1, 3:42 PM");
    expect(asked(at(2025, 11, 25, 15, 42))).toBe("Dec 25, 2025, 3:42 PM");
  });

  it("follows the 24-hour setting with and without a date", () => {
    expect(asked(at(2026, 11, 25, 15, 42), "24-hour")).toBe("15:42");
    expect(asked(at(2026, 11, 11, 15, 42), "24-hour")).toBe("Dec 11, 15:42");
  });

  it("is empty when the timestamp cannot be read", () => {
    expect(formatAskedAt("not a date", "locale", now)).toBe("");
  });
});
