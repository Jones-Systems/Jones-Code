# Skeptic check of persist-sweep1 by `retirement`

Status: IN PROGRESS. Clean worktree /home/user/wt/check-c (detached 5470b56eb). Scripts: /tmp/claude-0/s/643001522561/scratchpad/lifecycle/check/.

## Added by the group lead at the pause

The account's usage limit cut this check off before it could write its notes. The lead read its script and log
(scripts/retirement-check/). Nothing else from this check was saved.

- F1 reproduces end to end on clean main, with a fake provider session, a real delete, detach, purge and sweep.
  Live session: the sweep reports `failed`, the folder stays, no admission row. The stream ends with a second
  `thread.deleted` whose command_id is null. No session: the folder is removed.
- With a provider whose sessions are shared between threads, the second `thread.deleted` carries the delete's command ID,
  and the sweep keeps the folder because the session is still open.
- The two cases on a server-owned database file failed in the script's own setup ("SQLite reader pool requires exactly two
  or three slots"), so they prove nothing yet.
- No verdict yet on F1's fix, F2, F3, F4a, F5 or F7.
