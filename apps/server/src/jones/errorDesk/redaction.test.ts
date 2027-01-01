import { expect, it } from "vite-plus/test";

import { redactSummary } from "./redaction.ts";

it.each([
  ["Opening /home/jane/work/plan.md froze", "Opening [path] froze"],
  ["~/notes and ../secret/file.txt vanished", "[path] and [path] vanished"],
  [String.raw`C:\Users\Jane\plan.txt is gone`, "[path] is gone"],
  ['Could not open "/Users/Jane Doe/My Plans/a.txt" today', "Could not open [path] today"],
  ["apps/web/src/main.tsx went blank", "[path] went blank"],
  ["Mail jane.doe@example.com failed", "Mail [address] failed"],
  ["See https://example.com/t/abc?key=1 now", "See [link] now"],
  ["Thread 0c05b9c3-f744-4eb1-b475-8ac67d91d9c1 hung", "Thread [id] hung"],
  ["token=abc123 was printed", "token=[REDACTED] was printed"],
  ["The sidebar\n  froze and/or blinked", "The sidebar froze [path] blinked"],
])("redacts %j", (input, expected) => {
  expect(redactSummary(input)).toBe(expected);
});

it("keeps ordinary words and shortens long text", () => {
  expect(redactSummary("Codex did not start after 3 tries.")).toBe(
    "Codex did not start after 3 tries.",
  );
  expect(redactSummary("slow start ".repeat(100)).length).toBeLessThanOrEqual(400);
});
