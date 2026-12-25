xhigh

# Verdicts by A (main 044fed1bf, #2105 at 078aeef6d). Scratch: /tmp/claude-0/s/442583327566/scratchpad/a/

## WEB-3: STANDS WITH CHANGES. The loss is real; the plan as written would put text into answers that nobody typed.

- Reproduced on main (saved test: message kept, answer `undefined`). #2105 changes none of the files, and no open PR changes `questionAttachments.ts`, `composerDraftStore.ts`, `answerDraftBridge.ts`, `usePendingThreadRequests.ts` or `useQuestionAnswerAttachments.ts`.
- I tried the plan (save `customAnswer` as the prompt of the question's draft, put it back on start) with the real stores and two loads on one storage (a/web3doubt.test.ts.txt; it prints and passes):

| Case | Answer after the reload |
| --- | --- |
| only a file attached, nothing typed | `[report.pdf](t3-context://v1/file/file_file-1) ` |
| typed text and a file | `typed [report.pdf](t3-context://v1/file/file_file-1) ` |
| thread chip deleted from the text before the reload | the chip is back |
| "Remove all" attachments after typing | lost |
| an option chosen instead of the text | nothing comes back, nothing left in storage (right) |
| question answered elsewhere while the app was closed | nothing (right), draft gone from storage |
| question stopped while the app was closed | text moves to the message box (right) |
| same, but the thread synced before the restore ran | **text gone**: not in the message box, not saved |

- Why: loading a draft adds a link for each file and thread record that its text lacks (`composerDraftStore.ts:3199`, `toHydratedThreadDraft`). Right for a message, wrong for an answer. The markup would be sent to the agent. #2017 does not have this, because mobile drafts load without that step.
- `clearQuestionAttachmentDraft` (`useQuestionAnswerAttachments.ts:298`, "Remove all") clears the draft's text too.
- Last row: the listener at `questionAttachments.ts:469` moves unsent answers and then prunes. The bridge starts in a mount effect (`useAttentionStack.ts:138`), so the order is only luck. Restore when `questionAttachments.ts` is loaded, not in the bridge.

**Recommended: keep the typed answers in their own small storage instead of the draft.** A Jones module, for example `jones/questionAnswer/savedAnswers.ts`, one localStorage entry per request, called from `questionAttachments.ts`:
  1. initial state of `usePendingUserInputAnswers` = the saved answers (module load, so before any sync);
  2. subscribe at module level: a changed request is written (only `customAnswer` and `selectedOptionValues`, drop attachment counts), a request that is gone or empty is removed. Write changes that arrive from other windows too, otherwise a choice made here leaves text saved by the pop-out;
  3. delete an environment's entries where `clearComposerDraftsEnvironment` is called (`connection/platform.ts:922`), or answers outlive a removed computer. Check openprs for that file first; if it is taken, use a hook in `clearComposerDraftsEnvironment` itself;
  4. try/catch around storage, and ignore an entry that does not decode.
  This also keeps a chosen option with its note. With the draft, only the note returns and Send would then submit the note without the choice.
- If you keep the draft instead, all of these are needed: read the raw stored text rather than the loaded prompt, write the clean text back to the draft (also for a question with only a file), save again after "Remove all", restore at module load.
- **Your questions.** Wrong question: no, the key holds computer, thread, request and question. After closing: pruned by the existing listener once the thread is opened; until then it is invisible (the dock prunes the shared copy). Unsent message somewhere: no, I checked every reader of `draftsByThreadKey`; those that go over all drafts look at attachments or at real thread keys only. Not relevant with own storage. Choosing an option: yes, it must clear the text; the store already sets `customAnswer: ""`, so saving every change is enough. For "choice with note" the note must stay.
- Secrets: a question has no secret field (secret requests use another form), so nothing sensitive by type is newly stored. The message box already stores the same kind of text.
- Tests to add: the reload test, the file-only case, option chosen, stopped while closed (text in the message box), answered while closed (nothing left in storage).

## WEB-4: STANDS. Return `true` (failed) for every failure and show the toast.

- Counter-argument 1: an interrupt can be harmless, for example a newer call replacing an older one or the panel closing. Not here: the seven commands set no concurrency, so they run in parallel (`runtime.ts:534`) and never cancel each other, `runAtomCommand` is not tied to the component, and no caller passes a signal. The only source is the closed session, as `rpc/client.ts:139-143` says ("may or may not have applied it").
- Counter-argument 2: something relies on interrupted = success. No. I read all callers. It makes two more places wrong today: a cut-off delete shows "Removed checklist item" with an Undo, and "Clear completed" counts it as removed. `onCreateChecklist` already returns null, only without a message.
- Double add: on main a second press can add the item twice when the first was applied (visible, one click to undo; the same already happens today after an ordinary connection error). #2105 (from #2014) gives a repeated add the same item ID until it is confirmed, and an interrupted add keeps its ID too, so with #2105 the second press cannot double it. No extra code needed in WEB-4.
- Mobile already treats every failure as a failure (`ThreadChecklistRow.tsx:106,150`).
- The toast says "Could not add checklist item" although the outcome is unknown. Same text as for a dropped socket today, and the list corrects itself after the reconnect. Fine; "Could not confirm ..." would need new strings, not worth it.
- No open PR touches `apps/web/src/jones/threadChecklist/`.
- Remove the then unused import. Test: the saved browser test; also assert the delete case (no "Removed" toast).
- Run in Chromium on main and with the one-line fix (a/web4-main.txt, a/web4-trial.txt, reverted): main empties the text field and shows the box checked; with the fix the text stays and the box goes back to unchecked. **The saved test always fails as written**: it compares `cause` with `""` only to print it. Drop that key. It also renders no toast viewport, so `toast` is null either way; assert the toast through `toastManager` or render the viewport.
