import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  attentionKeysOf,
  deriveInputEntries,
  orderAttentionEntries,
  selectAttentionEntry,
  visibleAttentionEntries,
  type AttentionEntry,
  type AttentionThreadInput,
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
  const entries = [input("a"), input("b")];

  it("keeps the preferred entry while it is waiting", () => {
    expect(selectAttentionEntry(entries, "env-1:request-b")?.threadId).toBe("b");
  });

  it("falls to the first entry when the preferred one has gone or none is chosen", () => {
    expect(selectAttentionEntry(entries, "env-1:request-gone")?.threadId).toBe("a");
    expect(selectAttentionEntry(entries, null)?.threadId).toBe("a");
  });

  it("is empty when nothing waits", () => {
    expect(selectAttentionEntry([], "env-1:request-a")).toBeNull();
  });
});

describe("attentionKeysOf", () => {
  it("collects entry keys", () => {
    expect(attentionKeysOf([input("a"), input("b")])).toEqual(
      new Set(["env-1:request-a", "env-1:request-b"]),
    );
  });
});
