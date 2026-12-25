import { describe, expect, it } from "vite-plus/test";
import { userInputDraftKey } from "@t3tools/client-runtime/state/thread-requests";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { formatUserResponseChoiceWithNote } from "@t3tools/contracts/jones/userResponseRequest";
import { questionAttachmentDraftKey } from "../../state/question-attachments";
import {
  buildPendingUserInputAnswers,
  isPendingUserInputOptionSelected,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  withSavedTypedAnswers,
} from "./answers";

const question = {
  id: "target",
  header: "Target",
  question: "Which machine?",
  options: [{ label: "Remote", description: "Use the server", value: " exact remote value " }],
  multiSelect: false,
};
describe("mobile answer notes", () => {
  it("keeps an exact option value selected while editing its note", () => {
    const selected = togglePendingUserInputOptionSelection(
      question,
      undefined,
      " exact remote value ",
      { notes: true },
    );
    const noted = setPendingUserInputCustomAnswer(
      question,
      selected,
      " Use the server workspace ",
      { notes: true },
    );
    expect(
      isPendingUserInputOptionSelected(question, noted, " exact remote value ", { notes: true }),
    ).toBe(true);
    expect(buildPendingUserInputAnswers([question], { target: noted }, { notes: true })).toEqual({
      target: formatUserResponseChoiceWithNote(" exact remote value ", "Use the server workspace"),
    });
  });
  it("retains upstream custom-answer and blocked-upload behavior", () => {
    const selected = togglePendingUserInputOptionSelection(
      question,
      undefined,
      " exact remote value ",
    );
    const custom = setPendingUserInputCustomAnswer(question, selected, "A different target");
    expect(isPendingUserInputOptionSelected(question, custom, " exact remote value ")).toBe(false);
    expect(buildPendingUserInputAnswers([question], { target: custom })).toEqual({
      target: "A different target",
    });
    expect(
      buildPendingUserInputAnswers(
        [question],
        { target: { ...custom, attachmentsBlocked: true } },
        { notes: true },
      ),
    ).toBeNull();
  });
});

describe("typed answers saved with their question", () => {
  const environmentId = EnvironmentId.make("env-1");
  const threadId = ThreadId.make("5f1c-thread");
  const requestKey = userInputDraftKey(environmentId, threadId, "request-1");
  const saved = {
    [questionAttachmentDraftKey(environmentId, threadId, "request-1", "why-[now]")]: {
      text: "Because of the audit",
    },
    [questionAttachmentDraftKey(environmentId, threadId, "request-1", "photo")]: { text: "" },
    [`${environmentId}:${threadId}`]: { text: "A message to the thread" },
  };

  it("come back under the question they were typed for, and nothing else does", () => {
    expect(withSavedTypedAnswers({}, saved)).toEqual({
      [requestKey]: { "why-[now]": { customAnswer: "Because of the audit" } },
    });
  });

  it("give way to what was entered since", () => {
    const edited = { "why-[now]": { customAnswer: "" }, photo: { selectedOptionValues: ["a"] } };
    expect(withSavedTypedAnswers({ [requestKey]: edited }, saved)).toEqual({
      [requestKey]: edited,
    });
  });
});
