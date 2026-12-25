# Check of S1, A4, A2, A3, A1 (IN PROGRESS, by `processes`)

## S1: defect CONFIRMED; proposed fix INCOMPLETE (final variant runs still going)

- Own reproduction (`scratchpad/processes/s1/`, own mirror, no worktree patched). Unchanged code: Stop while the reopen
  waits for `sessionStatus` -> session still live, close of process 2 never started.
- With S1's fix (A): not live, close started. So it does cure the reported defect.
- BUT it is INCOMPLETE: one cleanup step of a normal failed open is still skipped on this path (it is skipped on unchanged code
  too). The detail is left out of this public branch and was given to the owner directly. A second variant (B) does the full cleanup.
- History: 659cff3fa and 5a8f21ef8 are listed in .git/shallow, so blame to them is the clone's edge, not authorship.
  "Jones change" still holds from the diff with ba148309 (upstream publishes with one synchronous Ref.update).
- Pending: alternative fix B (keep the wait, move the existing release handler forward), and runs without the installation gate.
- S1 variants done (installation gate on and off, same results): unchanged = still live after Stop; A (their fix) = closed, one cleanup
  step missing; B = closed, cleanup complete. B keeps the whole registration step uninterruptible, then attaches interruptibly under the
  EXISTING release handler (one uninterruptibleMask).

## A4: defect CONFIRMED but narrower than described; proposed patch OBJECTION

Own script `scratchpad/processes/acc/a4mine.ts` on an unpatched and a patched copy.

- Confirmed: login changed, no Auto launch since, exclude by id without context -> saves the OLD account.
- Narrower: their step 2 calls the selector without committing. With one committed Auto launch on the new login, unchanged code already REFUSES ("ambiguous").
- Patch leaves that Claude no-context case unfixed (they say so).
- Patch refuses legitimate edits, login UNCHANGED, with context, instance's probe failing: exclude by id (saved before, refused after);
  phases [both ids] with one probe failing (whole edit refused). Exact account key, or omitting context, still works.
- S1 second-writer check: under A the third open passes the retirement check (the "opening" fence is not retained) and is held only by
  workspaceDuty.hold. No overlap of two processes seen in any variant (max 1 alive).

## A2: CONFIRMED (own copies, unpatched fails / patched passes; control via homePath passes both)

- Driver passes the adapter the same processEnv and effectiveConfig (ClaudeDriver.ts:252-253), so the condition is the adapter's.
- 7 home layouts compared: patched driver == adapter in all; today they differ for own HOME, HOME with trailing slash, inherited CLAUDE_CONFIG_DIR + own HOME.
- A2 weight: docs/user/providers-claude.md:23 tells users to use CLAUDE_CONFIG_DIR and NOT HOME for a second account, so the trigger is off the
  documented path. Jones does support it on purpose (ClaudeDriver.test.ts:167, ClaudeHome.test.ts:22). Medium -> low-medium.

## A3: CONFIRMED, no objection

- Unpatched fails, patched passes on my copies. The shared rule (packages/shared/src/usageLimits.ts:30-44) keeps `individual` when no
  primary/secondary window exists, so credit-only plans are still refused. Worst case if a provider refuses anyway: one failed hop.
- With all patches applied: CodexFailoverAdmission, ClaudeDriver, selectAutoAccount, threadContentEvidence, claudeEvidence and
  ClaudeModeAvailability filters -> 5 files, 92 tests pass.

## A1: CONFIRMED

- Fake `claude` and `codex` binaries that only log: 3 observations = 3 real starts each, no reuse (acc/base/.../chk/a1-starts.test.ts). These probes
  FAIL by design; that a successful one is not cached either is from reading (no cache in the family adapters or in the probes).
- Double read reproduced: contentEvidence 2 advisories unpatched, 1 patched. Worth fixing alone (see final wording).
