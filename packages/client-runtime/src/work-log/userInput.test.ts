import { describe, expect, it } from "vite-plus/test";

import { getQuestionAnswerText } from "@t3tools/shared/questionAnswers";

import { getQuestionAnswerHistory, getQuestionAnswerPreview } from "./userInput.js";

// agy's ask_question submits 1-based option values that differ from the labels shown.
const numberedQuestion = {
  id: "q1",
  header: "Question 1",
  question: "What should happen next?",
  options: [
    { label: "Add focused tests", description: "Add focused tests", value: "1" },
    { label: "Refactor the module", description: "Refactor the module", value: "2" },
  ],
};

describe("answers to questions whose option values differ from their labels", () => {
  it("shows the picked option labels, not the submitted values", () => {
    expect(getQuestionAnswerText("1", numberedQuestion)).toBe("Add focused tests");
    expect(getQuestionAnswerText(["1", "2"], numberedQuestion)).toBe(
      "Add focused tests, Refactor the module",
    );
    expect(
      getQuestionAnswerHistory(
        {
          requestId: "request-1",
          answers: { q1: "1" },
          attachmentsByQuestionId: {},
          questionTextById: { q1: "What should happen next?" },
        },
        [numberedQuestion],
      ).preview,
    ).toBe("Add focused tests");
  });

  it("maps structured option values to human-readable labels when questions are provided", () => {
    const questions = [
      {
        id: "checkout-recovery",
        options: [
          { value: "branch", label: "Restore saved branch" },
          { value: "default", label: "New worktree from latest main" },
        ],
      },
    ];
    expect(getQuestionAnswerText("branch", questions[0]?.options)).toBe("Restore saved branch");
    expect(getQuestionAnswerText(["branch", "custom"], questions[0]?.options)).toBe(
      "Restore saved branch, custom",
    );
    expect(
      getQuestionAnswerPreview(
        {
          requestId: "request-2",
          answers: { "checkout-recovery": "default" },
          attachmentsByQuestionId: {},
          questionTextById: {
            "checkout-recovery":
              "This thread's worktree is missing. How would you like to continue?",
          },
        },
        questions,
      ),
    ).toBe("New worktree from latest main");
  });
});
