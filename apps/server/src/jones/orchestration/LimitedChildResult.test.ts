import { assert, describe, it } from "@effect/vitest";
import { RunId } from "@t3tools/contracts/baseSchemas";

import { limitedChildResultText, type LimitedChildResultFacts } from "./LimitedChildResult.ts";

const runId = RunId.make("run:child");
const endedAtMs = Date.parse("2026-12-01T10:00:00.000Z");
const resetAt = "2026-12-01T12:00:00.000Z";
const claudeMessage = "Claude usage limit reached. Send the message again once the limit resets.";
const note = `This task resumes automatically after ${resetAt} and will report again; do not re-send or re-delegate.`;

const facts = (overrides: Partial<LimitedChildResultFacts> = {}): LimitedChildResultFacts => ({
  text: claudeMessage,
  failure: { class: "usage_limit", message: claudeMessage, resetAt },
  runId,
  runEndedAtMs: endedAtMs,
  autoResumeEnabled: true,
  childArchived: false,
  childSettled: false,
  childProviderInstanceId: "claudeAgent",
  runProviderInstanceId: "claudeAgent",
  parentAbandoned: false,
  recovery: null,
  ...overrides,
});

const withMessage = (message: string) =>
  facts({ text: message, failure: { class: "usage_limit", message, resetAt } });

const unchanged: ReadonlyArray<{
  readonly name: string;
  readonly overrides: Partial<LimitedChildResultFacts>;
}> = [
  { name: "auto-resume is off", overrides: { autoResumeEnabled: false } },
  { name: "the child is archived", overrides: { childArchived: true } },
  { name: "the child is settled", overrides: { childSettled: true } },
  {
    name: "the child moved to another provider instance",
    overrides: { childProviderInstanceId: "claudeAgent_jace" },
  },
  { name: "the parent is settled, archived or deleted", overrides: { parentAbandoned: true } },
  {
    name: "the reset is not after the run ended",
    overrides: { runEndedAtMs: Date.parse(resetAt) },
  },
  {
    name: "the owner cancelled auto-resume for this limit",
    overrides: { recovery: { runId, resetAt, autoResume: false } },
  },
  {
    name: "the failure is not a usage limit",
    overrides: { failure: { class: "provider_error", message: claudeMessage } },
  },
  {
    name: "the failure has no reset time",
    overrides: { failure: { class: "usage_limit", message: claudeMessage } },
  },
  { name: "the failure text is not in the result", overrides: { text: "Something else." } },
];

describe("limitedChildResultText", () => {
  it("replaces the resend instruction with the scheduled resume and keeps the failure fact", () => {
    assert.equal(limitedChildResultText(facts()), `Claude usage limit reached.\n\n${note}`);
  });

  it("rewrites only the failure inside a result that also carries the child's last report", () => {
    const report = "Try again later is what I wrote.";
    const text = `${claudeMessage}\n\nLast assistant message before the run failed:\n\n${report}`;
    assert.equal(
      limitedChildResultText(facts({ text })),
      `Claude usage limit reached.\n\n${note}\n\nLast assistant message before the run failed:\n\n${report}`,
    );
  });

  it("strips a sentence that starts with another provider's retry instruction", () => {
    assert.equal(
      limitedChildResultText(withMessage("Grok usage limit reached. Try again later.")),
      `Grok usage limit reached.\n\n${note}`,
    );
  });

  it("keeps a failure that has no resend instruction and only adds the note", () => {
    const message = "Claude usage limit reached. This turn is paused until the limit resets in 2h.";
    assert.equal(limitedChildResultText(withMessage(message)), `${message}\n\n${note}`);
  });

  it.each(unchanged)("leaves the result alone when $name", ({ overrides }) => {
    const input = facts(overrides);
    assert.equal(limitedChildResultText(input), input.text);
  });

  it("still promises the resume when a different limit was recorded earlier", () => {
    const result = limitedChildResultText(
      facts({ recovery: { runId: RunId.make("run:older"), resetAt, autoResume: false } }),
    );
    assert.equal(result, `Claude usage limit reached.\n\n${note}`);
  });
});
