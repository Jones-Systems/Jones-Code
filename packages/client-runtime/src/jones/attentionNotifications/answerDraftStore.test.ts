/* oxlint-disable unicorn/require-post-message-target-origin -- the fake channel stands in for BroadcastChannel, whose postMessage takes no target origin */
import { describe, expect, it } from "@effect/vitest";

import {
  answerDraftAsText,
  answerDraftHasContent,
  answerDraftKey,
  createAnswerDraftStore,
  requestIdOfAnswerDraftKey,
  type AnswerDraftChannel,
} from "./answerDraftStore.ts";

/** An in-memory stand-in for BroadcastChannel: every member hears everyone but itself. */
function createBus() {
  const delayed: Array<() => void> = [];
  let paused = false;
  const members = new Set<{
    readonly listeners: Set<(event: { readonly data: unknown }) => void>;
  }>();
  const create = (): AnswerDraftChannel => {
    const member = { listeners: new Set<(event: { readonly data: unknown }) => void>() };
    members.add(member);
    return {
      postMessage: (message) => {
        // Structured clone, as the real channel does.
        const data: unknown = structuredClone(message);
        for (const other of members) {
          if (other === member) continue;
          for (const listener of other.listeners) {
            if (paused && (data as { kind?: string }).kind === "put")
              delayed.push(() => listener({ data }));
            else listener({ data });
          }
        }
      },
      addEventListener: (_type, listener) => member.listeners.add(listener),
      removeEventListener: (_type, listener) => member.listeners.delete(listener),
      close: () => members.delete(member),
    };
  };
  return {
    create,
    pause: () => {
      paused = true;
    },
    flush: () => {
      paused = false;
      for (const deliver of delayed.splice(0)) deliver();
    },
  };
}

const KEY = answerDraftKey("env-1", "thread-1", "req-1");

describe("answerDraftKey", () => {
  it("keys by environment, thread and request, and recovers the request id", () => {
    expect(KEY).toBe("env-1:thread-1:req-1");
    expect(requestIdOfAnswerDraftKey(KEY)).toBe("req-1");
    expect(requestIdOfAnswerDraftKey("env-1")).toBeNull();
  });
});

describe("answer draft store", () => {
  it("carries checklist members and notes into a new window, back to the dock, then prunes them", () => {
    const bus = createBus();
    const main = createAnswerDraftStore({ windowId: "main", createChannel: bus.create });
    const draft = { selection: new Map([["group", new Set(["one"])]]), note: "Keep the other" };
    main.setGuardDraft(KEY, draft);
    main.claimLease(KEY, "popout");
    const panel = createAnswerDraftStore({ windowId: "panel", createChannel: bus.create });
    expect(panel.get(KEY)?.guardDraft).toEqual(draft);
    panel.setGuardDraft(KEY, { ...draft, note: "Changed in pop-out" });
    panel.dockBack(KEY);
    expect(main.get(KEY)?.guardDraft).toEqual({ ...draft, note: "Changed in pop-out" });
    main.prune(new Set());
    expect(panel.get(KEY)).toBeUndefined();
    panel.dispose();
    main.dispose();
  });

  it("holds selections, custom text and the active question for one request", () => {
    const store = createAnswerDraftStore({ createChannel: () => null });
    store.setAnswer(KEY, "q1", { selectedOptionValues: ["a"] });
    store.setAnswer(KEY, "q2", { customAnswer: "typed" });
    store.setQuestionIndex(KEY, 1);
    expect(store.get(KEY)).toMatchObject({
      answers: { q1: { selectedOptionValues: ["a"] }, q2: { customAnswer: "typed" } },
      questionIndex: 1,
      lease: "inline",
    });
    expect(store.get(answerDraftKey("env-1", "thread-1", "other"))).toBeUndefined();
    store.dispose();
  });

  it("notifies subscribers once per change and not for a no-op index write", () => {
    const store = createAnswerDraftStore({ createChannel: () => null });
    let calls = 0;
    store.subscribe(() => (calls += 1));
    store.setQuestionIndex(KEY, 2);
    store.setQuestionIndex(KEY, 2);
    expect(calls).toBe(1);
    store.remove(KEY);
    store.remove(KEY);
    expect(calls).toBe(2);
    store.dispose();
  });

  it("works without any BroadcastChannel", () => {
    const store = createAnswerDraftStore({ createChannel: () => null });
    expect(() => store.setAnswer(KEY, "q1", { customAnswer: "x" })).not.toThrow();
    expect(store.get(KEY)?.answers["q1"]?.customAnswer).toBe("x");
    store.dispose();
  });

  it("keeps a pop-out lease against inline and dock claims until docked back", () => {
    const store = createAnswerDraftStore({ createChannel: () => null });
    store.claimLease(KEY, "popout");
    store.claimLease(KEY, "inline");
    store.claimLease(KEY, "dock");
    expect(store.get(KEY)?.lease).toBe("popout");
    store.claimLease(KEY, "inline", { force: true });
    expect(store.get(KEY)?.lease).toBe("inline");
    store.claimLease(KEY, "popout");
    store.dockBack(KEY);
    expect(store.get(KEY)?.lease).toBe("dock");
    // Docking back something that is not popped out changes nothing.
    store.claimLease(KEY, "inline");
    store.dockBack(KEY);
    expect(store.get(KEY)?.lease).toBe("inline");
    store.dispose();
  });

  it("prunes drafts whose request is no longer pending, and only those", () => {
    const store = createAnswerDraftStore({ createChannel: () => null });
    const other = answerDraftKey("env-1", "thread-2", "req-2");
    store.setAnswer(KEY, "q1", { customAnswer: "a" });
    store.setAnswer(other, "q1", { customAnswer: "b" });
    let calls = 0;
    store.subscribe(() => (calls += 1));
    store.prune(new Set([other]));
    expect(store.keys()).toEqual([other]);
    store.prune(new Set([other]));
    expect(calls).toBe(1);
    store.dispose();
  });

  describe("across windows", () => {
    it("keeps concurrent item and member deselections through delayed puts and joining snapshots", () => {
      const bus = createBus();
      const a = createAnswerDraftStore({ windowId: "a", createChannel: bus.create });
      const b = createAnswerDraftStore({ windowId: "b", createChannel: bus.create });
      const key = "env-1::guard:thread-1:hold:1";
      const initial = new Map<string, boolean | ReadonlySet<string>>([
        ["caches", true],
        ["logs", true],
        ["worktrees", new Set(["one", "two", "three"])],
      ]);
      // Neither window has saved a draft yet. Each first edit includes untouched defaults.
      bus.pause();
      a.setGuardDraft(key, { selection: new Map(initial).set("caches", false) }, initial);
      b.setGuardDraft(key, { selection: new Map(initial).set("logs", false) }, initial);
      bus.flush();
      const both = new Map(initial).set("caches", false).set("logs", false);
      for (const store of [a, b]) expect(store.get(key)?.guardDraft?.selection).toEqual(both);

      bus.pause();
      a.setGuardDraft(key, {
        selection: new Map(both).set("worktrees", new Set(["two", "three"])),
      });
      b.setGuardDraft(key, {
        selection: new Map(both).set("worktrees", new Set(["one", "three"])),
      });
      const joined = createAnswerDraftStore({ windowId: "c", createChannel: bus.create });
      const merged = new Map(both).set("worktrees", new Set(["three"]));
      expect(joined.get(key)?.guardDraft?.selection).toEqual(merged);
      bus.flush();
      for (const store of [a, b]) expect(store.get(key)?.guardDraft?.selection).toEqual(merged);

      // A deliberate recheck wins even when another window sends a later edit to a different member.
      bus.pause();
      a.setGuardDraft(key, {
        selection: new Map(merged).set("worktrees", new Set(["one", "three"])),
      });
      b.setGuardDraft(key, { selection: new Map(merged).set("worktrees", new Set()) });
      b.claimLease(key, "popout");
      bus.flush();
      const rechecked = new Map(both).set("worktrees", new Set(["one"]));
      for (const store of [a, b, joined]) {
        expect(store.get(key)?.guardDraft?.selection).toEqual(rechecked);
        expect(store.get(key)?.lease).toBe("popout");
        store.dispose();
      }
    });

    it("merges first member edits only within their hold revision, including an opt-in member", () => {
      const bus = createBus();
      const a = createAnswerDraftStore({ windowId: "a", createChannel: bus.create });
      const b = createAnswerDraftStore({ windowId: "b", createChannel: bus.create });
      const draft = (...members: string[]) => ({
        selection: new Map([["group", new Set(members)]]),
      });
      const first = "env-1::guard:thread-1:hold:1";
      const second = "env-1::guard:thread-1:hold:2";
      bus.pause();
      a.setGuardDraft(first, draft("two"));
      b.setGuardDraft(first, draft("one"));
      const initial = draft("one", "two").selection;
      a.setGuardDraft(second, draft("one", "two", "opt-in"), initial);
      b.setGuardDraft(second, draft("one"), initial);
      bus.flush();
      for (const store of [a, b]) {
        expect(store.get(first)?.guardDraft).toEqual(draft());
        expect(store.get(second)?.guardDraft).toEqual(draft("one", "opt-in"));
        store.dispose();
      }
    });

    it("merges delayed guard edits independently of pop-out and dock leases, including snapshots", () => {
      const bus = createBus();
      const a = createAnswerDraftStore({ windowId: "a", createChannel: bus.create });
      const b = createAnswerDraftStore({ windowId: "b", createChannel: bus.create });
      const key = "env-1::guard:thread-1:hold:1";
      const selection = new Map([["irreversible", false]]);
      a.setGuardDraft(key, { selection: new Map([["irreversible", true]]), note: "" });
      bus.pause();
      a.setGuardDraft(key, { selection });
      b.claimLease(key, "popout");
      b.setGuardDraft(key, { note: "Keep it" });
      // A joining window receives two snapshots taken before the writers converge.
      const joined = createAnswerDraftStore({ windowId: "c", createChannel: bus.create });
      expect(joined.get(key)?.guardDraft).toEqual({ selection, note: "Keep it" });
      bus.flush();
      for (const store of [a, b, joined]) {
        expect(store.get(key)?.guardDraft).toEqual({ selection, note: "Keep it" });
        expect(store.get(key)?.lease).toBe("popout");
      }
      bus.pause();
      a.setGuardDraft(key, { note: "Do not remove" });
      b.dockBack(key);
      b.setGuardDraft(key, { selection: new Map([...selection, ["logs", false]]) });
      bus.flush();
      for (const store of [a, b, joined]) {
        expect(store.get(key)?.guardDraft).toEqual({
          selection: new Map([...selection, ["logs", false]]),
          note: "Do not remove",
        });
        expect(store.get(key)?.lease).toBe("dock");
      }
      // Typing can outpace a simultaneous lease claim, even clearing the note.
      bus.pause();
      a.setGuardDraft(key, { note: "Do not" });
      a.setGuardDraft(key, { note: "" });
      b.claimLease(key, "popout");
      bus.flush();
      for (const store of [a, b, joined]) {
        expect(store.get(key)?.lease).toBe("popout");
        expect(store.get(key)?.guardDraft?.note).toBe("");
        expect(store.get(key)?.guardDraft?.selection?.get("irreversible")).toBe(false);
        store.dispose();
      }
    });

    it("mirrors edits, leases and removal between two windows", () => {
      const bus = createBus();
      const main = createAnswerDraftStore({ windowId: "main", createChannel: bus.create });
      const panel = createAnswerDraftStore({ windowId: "panel", createChannel: bus.create });
      main.setAnswer(KEY, "q1", { customAnswer: "from main" });
      expect(panel.get(KEY)?.answers["q1"]?.customAnswer).toBe("from main");
      main.claimLease(KEY, "popout");
      expect(panel.get(KEY)?.lease).toBe("popout");
      panel.setAnswer(KEY, "q1", { customAnswer: "from panel" });
      expect(main.get(KEY)?.answers["q1"]?.customAnswer).toBe("from panel");
      expect(main.get(KEY)?.lease).toBe("popout");
      panel.remove(KEY);
      expect(main.get(KEY)).toBeUndefined();
      main.dispose();
      panel.dispose();
    });

    it("hands a window opened later the drafts that already exist", () => {
      const bus = createBus();
      const main = createAnswerDraftStore({ windowId: "main", createChannel: bus.create });
      main.setAnswer(KEY, "q1", { selectedOptionValues: ["b"] });
      main.setQuestionIndex(KEY, 1);
      const panel = createAnswerDraftStore({ windowId: "panel", createChannel: bus.create });
      expect(panel.get(KEY)).toMatchObject({
        answers: { q1: { selectedOptionValues: ["b"] } },
        questionIndex: 1,
      });
      main.dispose();
      panel.dispose();
    });

    it("keeps this window's answers when another window first opens a question whose entry was pruned", () => {
      const bus = createBus();
      const local = { answers: { q1: { customAnswer: "typed here" } }, questionIndex: 1 };
      const main = createAnswerDraftStore({
        windowId: "main",
        createChannel: bus.create,
        readLocalDraft: () => local,
      });
      const other = createAnswerDraftStore({ windowId: "other", createChannel: bus.create });
      main.claimLease(KEY, "dock");
      main.prune(new Set());
      other.claimLease(KEY, "popout");
      expect(main.get(KEY)).toMatchObject({ ...local, lease: "popout" });
      // An answer the other window did write still arrives.
      other.setAnswer(KEY, "q1", { customAnswer: "" });
      expect(main.get(KEY)?.answers).toEqual({ q1: { customAnswer: "" } });
      main.dispose();
      other.dispose();
    });

    it("converges on one winner when two windows edit at once, in either arrival order", () => {
      const a = createAnswerDraftStore({ windowId: "a", createChannel: () => null });
      const b = createAnswerDraftStore({ windowId: "b", createChannel: () => null });
      a.setAnswer(KEY, "q1", { customAnswer: "from a" });
      b.setAnswer(KEY, "q1", { customAnswer: "from b" });
      const entryA = a.get(KEY)!;
      const entryB = b.get(KEY)!;
      expect(entryA.revision).toBe(entryB.revision);
      const receive = (first: typeof entryA, second: typeof entryA) => {
        let deliver: (data: unknown) => void = () => {};
        const store = createAnswerDraftStore({
          windowId: "receiver",
          createChannel: () => ({
            postMessage: () => {},
            addEventListener: (_type, listener) => {
              deliver = (data) => listener({ data });
            },
            removeEventListener: () => {},
            close: () => {},
          }),
        });
        deliver({ kind: "put", key: KEY, entry: first });
        deliver({ kind: "put", key: KEY, entry: second });
        const winner = store.get(KEY)?.answers["q1"]?.customAnswer;
        store.dispose();
        return winner;
      };
      // The greater writer id wins a revision tie regardless of which write arrives first.
      expect(receive(entryA, entryB)).toBe("from b");
      expect(receive(entryB, entryA)).toBe("from b");
      a.dispose();
      b.dispose();
    });

    it("ignores malformed and foreign messages", () => {
      const bus = createBus();
      const store = createAnswerDraftStore({ windowId: "main", createChannel: bus.create });
      const sender = bus.create();
      sender.postMessage({ kind: "put", key: KEY, entry: { nonsense: true } });
      sender.postMessage("not an object");
      sender.postMessage({ kind: "snapshot", to: "someone-else", entries: {} });
      expect(store.keys()).toEqual([]);
      store.dispose();
    });
  });
});

describe("answer draft content helpers", () => {
  it("treats typed text or a chosen option as content, and whitespace as none", () => {
    const store = createAnswerDraftStore({ createChannel: () => null });
    expect(answerDraftHasContent(store.get(KEY))).toBe(false);
    store.setAnswer(KEY, "q1", { customAnswer: "   " });
    expect(answerDraftHasContent(store.get(KEY))).toBe(false);
    store.setAnswer(KEY, "q1", { customAnswer: "my answer" });
    expect(answerDraftHasContent(store.get(KEY))).toBe(true);
    expect(answerDraftAsText(store.get(KEY))).toBe("my answer");
    store.setAnswer(KEY, "q1", { selectedOptionValues: ["x", "y"] });
    expect(answerDraftAsText(store.get(KEY))).toBe("x, y");
    store.dispose();
  });
});
