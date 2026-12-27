import {
  answerDraftKey,
  createAnswerDraftStore,
} from "@t3tools/client-runtime/jones/attention-notifications";
import { userInputDraftKey } from "@t3tools/client-runtime/state/thread-requests";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import {
  usePendingUserInputAnswers,
  usePendingUserInputQuestionIndex,
} from "../../questionAttachments";
import { mirrorGuardDrafts } from "./attentionPanelBridge";
import { readLocalAnswerDraft, startAnswerDraftBridge } from "./answerDraftBridge";

const localKey = userInputDraftKey("env-1", "thread-1", "request-1");
const sharedKey = answerDraftKey("env-1", "thread-1", "request-1");

function resetLocalDrafts() {
  usePendingUserInputAnswers.setState({}, true);
  usePendingUserInputQuestionIndex.setState({}, true);
}

/** A bridge between this window's draft stores and an in-memory shared store, torn down on dispose. */
function bridge(beforeStart?: () => void) {
  resetLocalDrafts();
  beforeStart?.();
  const shared = createAnswerDraftStore({
    windowId: "test",
    createChannel: () => null,
    readLocalDraft: readLocalAnswerDraft,
  });
  const stop = startAnswerDraftBridge(shared);
  return {
    shared,
    stop,
    [Symbol.dispose]: () => {
      stop();
      shared.dispose();
      resetLocalDrafts();
    },
  };
}

const setLocalAnswers = (
  answers: Record<string, { customAnswer?: string; selectedOptionValues?: string[] }>,
) => usePendingUserInputAnswers.setState((state) => ({ ...state, [localKey]: answers }));

describe("answer draft bridge", () => {
  it("mirrors an answer edited in this window into the shared store", () => {
    using app = bridge();
    setLocalAnswers({ question: { selectedOptionValues: ["a"], customAnswer: "because" } });
    expect(app.shared.get(sharedKey)?.answers).toEqual({
      question: { selectedOptionValues: ["a"], customAnswer: "because" },
    });
  });

  it("adopts a draft that existed before it started", () => {
    using app = bridge(() => setLocalAnswers({ question: { customAnswer: "already typed" } }));
    expect(app.shared.get(sharedKey)?.answers).toEqual({
      question: { customAnswer: "already typed" },
    });
  });

  it("applies an answer that arrives from another window", () => {
    using app = bridge();
    app.shared.replaceAnswers(sharedKey, { question: { customAnswer: "from the pop-out" } });
    expect(usePendingUserInputAnswers.getState()[localKey]).toEqual({
      question: { customAnswer: "from the pop-out" },
    });
  });

  it("does not write back what it just applied", () => {
    using app = bridge();
    const setIndex = vi.spyOn(app.shared, "setQuestionIndex");
    const replace = vi.spyOn(app.shared, "replaceAnswers");
    app.shared.replaceAnswers(sharedKey, { question: { customAnswer: "from the pop-out" } });
    app.shared.setQuestionIndex(sharedKey, 2);

    // Both edits reached this window's stores, and neither was echoed back as a local edit.
    expect(usePendingUserInputQuestionIndex.getState()[localKey]).toBe(2);
    expect(usePendingUserInputAnswers.getState()[localKey]).toEqual({
      question: { customAnswer: "from the pop-out" },
    });
    expect(setIndex).toHaveBeenCalledOnce();
    expect(replace).toHaveBeenCalledOnce();
  });

  it("removes the shared draft when this window's draft is cleared", () => {
    using app = bridge();
    setLocalAnswers({ question: { customAnswer: "typed" } });
    expect(app.shared.get(sharedKey)).toBeDefined();
    usePendingUserInputAnswers.setState({}, true);
    expect(app.shared.get(sharedKey)).toBeUndefined();
  });

  it("carries the question index both ways", () => {
    using app = bridge();
    setLocalAnswers({ question: { customAnswer: "typed" } });
    usePendingUserInputQuestionIndex.setState({ [localKey]: 2 });
    expect(app.shared.get(sharedKey)?.questionIndex).toBe(2);

    app.shared.setQuestionIndex(sharedKey, 1);
    expect(usePendingUserInputQuestionIndex.getState()[localKey]).toBe(1);
  });

  describe("after the shared draft was retired while the question is still open", () => {
    const answers = { first: { customAnswer: "long answer" } };
    const retired = () => {
      const app = bridge();
      setLocalAnswers(answers);
      usePendingUserInputQuestionIndex.setState({ [localKey]: 1 });
      app.shared.prune(new Set());
      expect(app.shared.get(sharedKey)).toBeUndefined();
      return app;
    };

    it("keeps the answers when the question changes", () => {
      using app = retired();
      usePendingUserInputQuestionIndex.setState({ [localKey]: 0 });
      expect(usePendingUserInputAnswers.getState()[localKey]).toEqual(answers);
      expect(app.shared.get(sharedKey)).toMatchObject({ answers, questionIndex: 0 });
    });

    it("stays on the open question when an answer changes", () => {
      using app = retired();
      const next = { ...answers, second: { customAnswer: "pasted" } };
      setLocalAnswers(next);
      expect(usePendingUserInputQuestionIndex.getState()[localKey]).toBe(1);
      expect(app.shared.get(sharedKey)).toMatchObject({ answers: next, questionIndex: 1 });
    });

    it.each(["inline", "popout"] as const)("keeps both when the %s panel claims it", (surface) => {
      using app = retired();
      app.shared.claimLease(sharedKey, surface);
      expect(usePendingUserInputAnswers.getState()[localKey]).toEqual(answers);
      expect(usePendingUserInputQuestionIndex.getState()[localKey]).toBe(1);
      expect(app.shared.get(sharedKey)).toMatchObject({
        answers,
        questionIndex: 1,
        lease: surface,
      });
    });
  });

  it("leaves keys that are not request drafts alone", () => {
    using app = bridge();
    usePendingUserInputAnswers.setState({
      "not a request key": { question: { customAnswer: "x" } },
    });
    expect(app.shared.keys()).toEqual([]);
  });

  it("stops mirroring once stopped", () => {
    using app = bridge();
    app.stop();
    setLocalAnswers({ question: { customAnswer: "typed after stop" } });
    expect(app.shared.get(sharedKey)).toBeUndefined();
  });
});

describe("unsent answers when the page reloads", () => {
  const environmentId = EnvironmentId.make("env-1");
  const threadId = ThreadId.make("thread-1");
  const requestId = RuntimeRequestId.make("request-1");
  const typed = { question: { customAnswer: "ten minutes of typing" } };

  /** Opens the page again and again on one browser storage. */
  function browser() {
    const saved = new Map<string, string>();
    vi.stubGlobal(
      "window",
      Object.assign(new EventTarget(), {
        localStorage: {
          getItem: (key: string) => saved.get(key) ?? null,
          setItem: (key: string, value: string) => void saved.set(key, value),
          removeItem: (key: string) => void saved.delete(key),
          key: (index: number) => [...saved.keys()][index] ?? null,
          get length() {
            return saved.size;
          },
        },
      }),
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
      vi.resetModules();
    });
    const open = async () => {
      vi.resetModules();
      const { usePendingUserInputAnswers: answers } = await import("../../questionAttachments");
      const { useComposerDraftStore: drafts } = await import("../../composerDraftStore");
      const requests = await import("@t3tools/client-runtime/state/thread-requests");
      return {
        answers,
        message: () => drafts.getState().getComposerDraft({ environmentId, threadId })?.prompt,
        sync: requests.makeThreadRequestsResolvedAnnouncer(environmentId, threadId),
      };
    };
    return { open, saved };
  }

  it("keeps what was typed and chosen", async () => {
    const { open } = browser();
    const first = await open();
    first.answers.setState({ [localKey]: typed });
    const answers = {
      ...typed,
      choice: { customAnswer: "", selectedOptionValues: ["a", "b"] },
    };
    first.answers.setState({ [localKey]: answers });

    const second = await open();
    expect(second.answers.getState()).toEqual({ [localKey]: answers });
    // Choosing an option takes the text out of the answer.
    const chosen = { question: { customAnswer: "", selectedOptionValues: ["a"] } };
    second.answers.setState({ [localKey]: chosen });

    const third = await open();
    third.sync([{ id: requestId, status: "pending" }]);
    expect(third.answers.getState()).toEqual({ [localKey]: chosen });
  });

  it.each([
    ["moves the text to the message box when the question was stopped", "ten minutes of typing"],
    ["forgets the text when the question was answered elsewhere", undefined],
  ])("%s", async (_name, message) => {
    const { open, saved } = browser();
    (await open()).answers.setState({ [localKey]: typed });
    const reopened = await open();
    const answered = { status: "resolved", answers: { question: "from the phone" } } as const;
    reopened.sync([{ id: requestId, ...(message ? { status: "cancelled" } : answered) }]);
    expect(reopened.message()).toBe(message);
    expect(reopened.answers.getState()).toEqual({});
    expect([...saved.keys()].filter((key) => key.includes(requestId))).toEqual([]);
  });

  it("forgets the answers of a removed environment only", async () => {
    const { open } = browser();
    const otherKey = userInputDraftKey("env-10", "thread-1", "request-1");
    (await open()).answers.setState({ [localKey]: typed, [otherKey]: typed });
    const { clearSavedAnswers } = await import("../questionAnswer/savedAnswers");
    clearSavedAnswers(environmentId);
    expect((await open()).answers.getState()).toEqual({ [otherKey]: typed });
  });

  it("skips a damaged entry and keeps typing without storage", async () => {
    const { open, saved } = browser();
    const otherKey = userInputDraftKey("env-2", "thread-1", "request-1");
    (await open()).answers.setState({ [localKey]: typed, [otherKey]: typed });
    for (const key of saved.keys()) if (key.includes("env-2")) saved.set(key, "{");
    const reopened = await open();
    expect(reopened.answers.getState()).toEqual({ [localKey]: typed });

    vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
      throw new Error("full");
    });
    const longer = { question: { customAnswer: "ten minutes of typing and more" } };
    reopened.answers.setState({ [localKey]: longer });
    expect(reopened.answers.getState()).toEqual({ [localKey]: longer });
  });
});

it("restores a reloaded approval's note and member ticks without reviving a panel lease", () => {
  let snapshot: string | null = null;
  const memory = {
    readDrafts: () => snapshot,
    saveDrafts: (next: string | null) => {
      snapshot = next;
    },
    onClosed: () => () => {},
  };
  const key = "env::guard:thread:hold:1";
  const draft = {
    note: "Keep the report",
    selection: new Map<string, boolean | Set<string>>([
      ["cache", false],
      ["reports", new Set(["first"])],
      ["empty", new Set()],
    ]),
  };
  using before = bridge();
  const stop = mirrorGuardDrafts(before.shared, memory);
  before.shared.claimLease(key, "popout");
  before.shared.setGuardDraft(key, draft);
  stop?.();
  using after = bridge();
  mirrorGuardDrafts(after.shared, memory);
  expect(after.shared.get(key)?.lease).toBe("inline");
  expect(after.shared.get(key)?.guardDraft).toEqual(draft);
  expect(after.shared.get("env::guard:thread:hold:2")).toBeUndefined();
  after.shared.remove(key);
  expect(snapshot).toBeNull();
});
