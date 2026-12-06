import { carryDisplacedCustomAnswerIntoPrompt } from "../../pendingUserInput";

interface Displacement {
  draft: string;
  key: string;
  text: string;
  before: string;
  after: string;
  /** Attachments set aside with the text, so a withdrawal can bring them back to the answer. */
  attachmentIds: ReadonlyArray<string>;
}

// Exact draft snapshots fence undo from equal text typed later by the user.
export class DisplacedAnswerLedger {
  private entries: Displacement[] = [];

  record(
    draft: string,
    key: string,
    text: string,
    before: string,
    after: string,
    attachmentIds: ReadonlyArray<string> = [],
  ) {
    this.entries.push({ draft, key, text, before, after, attachmentIds });
  }

  withdraw(draft: string, key: string, answer: string, prompt: string): string {
    return this.withdrawEntry(draft, key, answer, prompt).prompt;
  }

  /** The prompt after the text goes back, plus the attachments that were set aside with it. */
  withdrawEntry(
    draft: string,
    key: string,
    answer: string,
    prompt: string,
  ): { readonly prompt: string; readonly attachmentIds: ReadonlyArray<string> } {
    const index = this.entries.findLastIndex(
      (entry) => entry.draft === draft && entry.key === key && entry.text.trim() === answer.trim(),
    );
    const entry = this.entries[index];
    if (!entry) return { prompt, attachmentIds: [] };
    const { attachmentIds } = entry;
    const later = this.entries.slice(index + 1).filter((item) => item.draft === draft);
    let expected = entry.after;
    for (const item of later) {
      if (item.before !== expected) return { prompt, attachmentIds };
      expected = item.after;
    }
    if (prompt !== expected) return { prompt, attachmentIds };
    let restored = entry.before;
    for (const item of later) {
      item.before = restored;
      restored = carryDisplacedCustomAnswerIntoPrompt(restored, item.text);
      item.after = restored;
    }
    this.entries.splice(index, 1);
    return { prompt: restored, attachmentIds };
  }
}
