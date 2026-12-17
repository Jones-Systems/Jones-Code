import { describe, expect, it } from "vite-plus/test";

import { precedingAssistantMessageId } from "./contextMessage";

const assistant = (id: string) => ({ id, type: "assistant_message" });
const question = (id: string, requestId: string) => ({ id, type: "user_input_request", requestId });
const other = (id: string) => ({ id, type: "command_execution" });

describe("precedingAssistantMessageId", () => {
  it("finds the nearest assistant message before the question", () => {
    expect(
      precedingAssistantMessageId(
        [assistant("m1"), other("c1"), assistant("m2"), other("c2"), question("q", "r1")],
        "r1",
      ),
    ).toBe("m2");
  });

  it("ignores assistant messages after the question", () => {
    expect(
      precedingAssistantMessageId([assistant("m1"), question("q", "r1"), assistant("m2")], "r1"),
    ).toBe("m1");
  });

  it("uses the right question when several are in the thread", () => {
    const items = [assistant("m1"), question("q1", "r1"), assistant("m2"), question("q2", "r2")];
    expect(precedingAssistantMessageId(items, "r1")).toBe("m1");
    expect(precedingAssistantMessageId(items, "r2")).toBe("m2");
  });

  it("falls back to the latest assistant message when the question is not listed yet", () => {
    expect(precedingAssistantMessageId([assistant("m1"), assistant("m2")], "r-new")).toBe("m2");
  });

  it("is null when there is no assistant message to show", () => {
    expect(precedingAssistantMessageId([question("q", "r1")], "r1")).toBeNull();
    expect(precedingAssistantMessageId([], "r1")).toBeNull();
  });
});
