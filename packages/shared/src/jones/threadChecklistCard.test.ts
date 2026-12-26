import { describe, expect, it } from "vite-plus/test";

import { compactDynamicToolOutput } from "../toolOutput.ts";
import { readThreadChecklistCard } from "./threadChecklistCard.ts";

const card = { threadId: "thread-1", checklistId: "qa" };

const checklistResult = (itemCount: number) => {
  const items = Array.from({ length: itemCount }, (_, index) => ({
    id: `item-${index}`,
    text: `Check step ${index} `.repeat(20),
    status: index % 3 === 0 ? "done" : "open",
    section: `Section ${index % 5}`,
    note: null,
    details: "項".repeat(4000),
  }));
  return JSON.stringify({
    threadId: card.threadId,
    checklist: { checklistId: card.checklistId, title: "QA", items },
    checklists: [{ checklistId: card.checklistId, title: "QA", primary: true }],
    threadChecklistCard: card,
  });
};

describe("thread checklist chat cards", () => {
  it("keeps the card marker of a large checklist result through compaction", () => {
    const text = checklistResult(200);
    expect(text.length).toBeGreaterThan(512 * 1024);
    for (const tool of [
      "mcp__t3-code__t3_thread_checklist_update",
      "mcp__t3-code__t3_thread_checklist_read",
    ]) {
      expect(
        compactDynamicToolOutput({ content: [{ type: "text", text }] }, tool)?.threadChecklistCard,
      ).toEqual(card);
    }
  });

  it("only lets checklist tools show a card", () => {
    const text = checklistResult(2);
    expect(
      compactDynamicToolOutput(
        { content: [{ type: "text", text }] },
        "mcp__t3-code__t3_thread_read",
      )?.threadChecklistCard,
    ).toBeUndefined();
    expect(compactDynamicToolOutput(text)?.threadChecklistCard).toBeUndefined();
  });

  it("ignores malformed card markers", () => {
    const tool = "t3_thread_checklist_update";
    expect(readThreadChecklistCard(tool, card)).toEqual(card);
    expect(readThreadChecklistCard(tool, { threadId: "thread-1" })).toBeUndefined();
    expect(readThreadChecklistCard(tool, { ...card, checklistId: "" })).toBeUndefined();
    expect(
      readThreadChecklistCard(tool, { ...card, checklistId: "x".repeat(129) }),
    ).toBeUndefined();
    expect(readThreadChecklistCard(tool, "qa")).toBeUndefined();
    expect(readThreadChecklistCard("send_to_user", card)).toBeUndefined();
  });
});
