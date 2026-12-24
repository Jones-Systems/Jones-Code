import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  personalThreadKey,
  type PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import {
  PERSONAL_THREAD_LIMITS,
  personalThreadExpandedKey,
  personalThreadLimitKey,
  readPersonalThreadWindow,
  projectPersonalThreadWindow,
} from "./personalThreadWindow";

describe("personal thread window storage", () => {
  let stored: Map<string, string>;

  beforeEach(() => {
    stored = new Map();
    vi.stubGlobal("window", {
      localStorage: { getItem: (key: string) => stored.get(key) ?? null },
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("defaults missing preferences to five threads without expansion", () => {
    expect(readPersonalThreadWindow("work-a")).toEqual({ limit: 5, expanded: false });
  });

  it("reads valid preferences independently for each workstream", () => {
    const limits = [1, ...PERSONAL_THREAD_LIMITS, 7, 999];
    for (const limit of limits) {
      const id = `work-${limit}`;
      stored.set(personalThreadLimitKey(id), JSON.stringify(limit));
      stored.set(personalThreadExpandedKey(id), "true");
    }
    for (const limit of limits) {
      expect(readPersonalThreadWindow(`work-${limit}`)).toEqual({ limit, expanded: true });
    }
    expect(readPersonalThreadWindow("work-unset")).toEqual({ limit: 5, expanded: false });
  });

  it("stores Unassigned separately from named workstream IDs", () => {
    expect(readPersonalThreadWindow(null)).toEqual({ limit: 5, expanded: false });
    stored.set(personalThreadLimitKey(null), "12");
    stored.set(personalThreadExpandedKey(null), "true");
    stored.set(personalThreadLimitKey("unassigned"), "7");
    expect(readPersonalThreadWindow(null)).toEqual({ limit: 12, expanded: true });
    expect(readPersonalThreadWindow("unassigned")).toEqual({ limit: 7, expanded: false });
  });

  it.each(["not-json", "0", "-1", "7.5", '"10"', "null", "{}", "1000"])(
    "falls back for invalid stored limit %s without discarding valid expansion",
    (value) => {
      stored.set(personalThreadLimitKey("work-a"), value);
      stored.set(personalThreadExpandedKey("work-a"), "true");
      expect(readPersonalThreadWindow("work-a")).toEqual({ limit: 5, expanded: true });
    },
  );

  it.each(["not-json", '"true"', "1", "null"])(
    "falls back for invalid stored expansion %s without discarding a valid limit",
    (value) => {
      stored.set(personalThreadLimitKey("work-a"), "15");
      stored.set(personalThreadExpandedKey("work-a"), value);
      expect(readPersonalThreadWindow("work-a")).toEqual({ limit: 15, expanded: false });
    },
  );

  it("uses defaults when browser storage is unavailable", () => {
    vi.stubGlobal("window", {
      get localStorage() {
        throw new Error("storage unavailable");
      },
    });
    expect(readPersonalThreadWindow("work-a")).toEqual({ limit: 5, expanded: false });
  });
});

describe("personal thread window visibility", () => {
  const threads = Array.from({ length: 16 }, (_, index) => ({
    id: ThreadId.make(`thread-${16 - index}`),
    environmentId: EnvironmentId.make("test-env"),
  }));
  const window = { collapsed: false, expanded: false, limit: 5 };
  const routedState = (...indices: number[]): PersonalWorkstreamsState => ({
    workstreams: [],
    environments: [],
    assignmentsByThreadKey: new Map(),
    pendingThreadKeys: new Set(),
    canCreate: false,
    routedUnseenByThreadKey: new Map(
      indices.map((index) => [
        personalThreadKey(threads[index]!),
        {
          threadId: threads[index]!.id,
          workstreamId: "work-a",
          revision: 1,
          routedAt: "2026-11-16T12:00:00.000Z",
        },
      ]),
    ),
  });

  it("keeps the natural order and thread identities at each limit", () => {
    for (const limit of [...PERSONAL_THREAD_LIMITS, 7]) {
      const { visibleThreads: visible } = projectPersonalThreadWindow(threads, {
        ...window,
        limit,
      });
      expect(visible).toHaveLength(limit);
      visible.forEach((thread, index) => expect(thread).toBe(threads[index]));
      expect(threads).toHaveLength(16);
    }
  });

  it("returns the original array when expanded", () => {
    expect(projectPersonalThreadWindow(threads, { ...window, expanded: true }).visibleThreads).toBe(
      threads,
    );
  });

  it("returns the original array when no threads are hidden", () => {
    for (const visible of [[], threads.slice(0, 3), threads.slice(0, 5)]) {
      expect(projectPersonalThreadWindow(visible, window).visibleThreads).toBe(visible);
    }
  });

  it("shows only routed and retained rows in a collapsed group, without a footer count", () => {
    expect(
      projectPersonalThreadWindow(
        threads,
        { ...window, collapsed: true },
        {
          state: routedState(6, 10),
          retainedThreadKey: personalThreadKey(threads[1]!),
        },
      ),
    ).toEqual({
      visibleThreads: [threads[1], threads[6], threads[10]],
      hiddenCount: 13,
      showMoreCount: 0,
    });
  });

  it("surfaces overflow in order and counts only the rows still hidden", () => {
    const routed = {
      state: routedState(1, 7, 12),
      retainedThreadKey: personalThreadKey(threads[9]!),
    };
    expect(projectPersonalThreadWindow(threads, window, routed)).toEqual({
      visibleThreads: [...threads.slice(0, 5), threads[7], threads[9], threads[12]],
      hiddenCount: 8,
      showMoreCount: 8,
    });
    expect(
      projectPersonalThreadWindow(threads.slice(0, 6), window, {
        state: routedState(5),
        retainedThreadKey: null,
      }).showMoreCount,
    ).toBe(0);
  });

  it("keeps always-show threads visible when collapsed, beyond the limit, and in Unassigned", () => {
    const base = routedState(6);
    const state = {
      ...base,
      alwaysShowThreadKeys: new Set([
        personalThreadKey(threads[2]!),
        personalThreadKey(threads[11]!),
      ]),
    };
    expect(
      projectPersonalThreadWindow(
        threads,
        { ...window, collapsed: true },
        { state, retainedThreadKey: null },
      ).visibleThreads,
    ).toEqual([threads[2], threads[6], threads[11]]);

    expect(
      projectPersonalThreadWindow(threads, window, { state, retainedThreadKey: null }),
    ).toEqual({
      visibleThreads: [...threads.slice(0, 5), threads[6], threads[11]],
      hiddenCount: 9,
      showMoreCount: 9,
    });

    expect(
      projectPersonalThreadWindow(
        threads,
        { ...window, collapsed: true },
        { state, retainedThreadKey: null, includeRoutedUnseen: false },
      ).visibleThreads,
    ).toEqual([threads[2], threads[11]]);
  });
});
