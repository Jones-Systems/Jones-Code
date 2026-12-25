xhigh

# B: web and mobile. Notes

## Cross-checks 1 to 4: done (verdicts in doubt-by-b.md)

- CI-5 STANDS (real installs compared). CI-3 STANDS (98,808 differential cases + 40,000 ownership cases, 0 differences; 74 of 74 tests; open #1932 changes the same two files). RT-1 STANDS (retry all but an authorization error; Workstreams retry belongs in the controller). RT-6 STANDS WITH CHANGES (limit reads only, never decisions).
- New: a publish decision is interrupted on the server when its page is closed mid-push (server file, see RT-6).
- Worktree clean, nothing committed. Next: WEB-1, MOB-2, MOB-4; WEB-3 and WEB-4 after A's verdict.

## WEB-1: FIXED, commit 907f58f4a7 "perf(web): stop redrawing the idle sidebar every second"

- Open question settled: yes. With the plain minute clock (WEB-1.patch) a wake whose 50 ms timer is cancelled by any thread change stays hidden until the next minute. So that patch is not used.
- Fix: `useThreadStatusFilter.ts` follows the minute clock plus a snapshot "last snooze end that has passed", checked on the same second clock as today but rendering only when it changes. No change in Sidebar.tsx (taken by open PRs).
- Real sidebar in Chromium, 6 idle seconds: before 6 renders / 78, 150, 303 ms at 60 / 300 / 900 threads; after 0 renders, 0 ms. Wake shown after: 130 to 1052 ms; before 800 to 1044 ms (same, incl. the two race cases).
- Test (extended useThreadStatusFilter.browser.test.tsx, current and legacy layout): before 2 failed (20 renders in 20 idle seconds), after pass. 31 files / 644 tests pass (threadStatusFilter, sidebarProfiles, workstreams, Sidebar.browser). fmt, lint, web typecheck, strict boundary (0 violations), test caps OK. #2105 does not touch these files.
- Only difference left: with the activity window on (off by default), a thread that leaves the window does so on the minute, up to 60 s later than before.
- Browser tests: scratch b/bt.sh runs apps/web tests with the preinstalled Chromium (symlinked under the build number Playwright wants).

## WEB-3: FIXED, commit c32bca6c75 "fix(web): keep a half-typed answer to an agent's question through a reload"

- As A recommended: own small storage (one localStorage entry per request), not the question's composer draft. New Jones module `apps/web/src/jones/questionAnswer/savedAnswers.ts`; two-line hook in `questionAttachments.ts` (read at module load, save on change), one line in `connection/platform.ts` (removed environment). Recorded in `scripts/jones/boundary/fragments/question-answer-field.json` (no open PR changes it; inventory.json, features.json and checks.json are taken, so not touched). All other files free too; #2105 does not change them.
- Tests in `jones/attentionNotifications/answerDraftBridge.test.ts` (extended, already registered): two or three page loads on one storage with the real stores. Before: 4 failed / 13 passed (answers `{}` after the reload; the text of a question stopped meanwhile lost). After: 17 passed. Cases: typed + chosen kept, option instead of text, stopped meanwhile (text in the message box, storage empty), answered elsewhere (nothing left), removed environment only, damaged entry, full storage.
- Checks: 6 unit files, 34 browser files (505 tests) around questions, dock, superwhisper, attachments, connection; fmt, lint, web typecheck, strict boundary (0), test caps OK. Real Chromium storage checked with a throwaway test (attachment counts are not stored).
- Left as is: a saved answer whose thread is never opened again stays in storage (same as saved message drafts). The question position is not restored (starts at the first question). Not tried in the running app.
