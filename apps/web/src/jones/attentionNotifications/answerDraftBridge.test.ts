import {
  answerDraftKey,
  createAnswerDraftStore,
} from "@t3tools/client-runtime/jones/attention-notifications";
import { userInputDraftKey } from "@t3tools/client-runtime/state/thread-requests";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  usePendingUserInputAnswers,
  usePendingUserInputQuestionIndex,
} from "../../questionAttachments";
import { startAnswerDraftBridge } from "./answerDraftBridge";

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
  const shared = createAnswerDraftStore({ windowId: "test", createChannel: () => null });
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
