# Sub-agent A, launch notices (T2, T4)

Effort: xhigh. Branch cloud/harden-20261225-jace-jones-code-orchestration-launch-notices in /home/user/wt/a, on origin/main 044fed1bf. Two local commits, not pushed. Working tree clean.

## T2, fixed: 0929adec6

- Place on main: apps/server/src/mcp/toolkits/project/handlers.ts:474-482 (keyed path returns early) and :845 (registration has no afterForwarding step).
- Trigger: an agent in a thread calls t3_thread_launch with notifyOnCompletion:true and either clientRequestId or environmentId.
- Consequence: the call succeeds, no notice is registered, the caller stays idle after its turn. Keyed launches also returned no link. Linked launches never joined the caller's thread group.
- Before: 3 failed, 22 passed (a/t2-BEFORE-final.log): expected 'no notice' to include 'ended: interrupted' (keyed), 'ended: completed' (linked, and the accepted launch in the third test).
- After: 25 passed (a/t2-AFTER-final.log).

## T4, fixed: 5d0acf5d2

- Place on main: apps/server/src/jones/mcp/delegatedTaskWorkspace/DelegatedTaskWorkspace.ts:130-138.
- Trigger: delegate_task with a worktree strategy whose branch exists already or conflicts with an existing branch.
- Consequence: the refusal told the agent to pass another base or set startFromOrigin.
- Before: 1 failed, 19 passed (a/t4-BEFORE.log). After: 31 passed over DelegatedTaskWorkspace.test.ts and jones/slotPool (a/t4-AFTER.log).

## Checks

Related tests before the T4 commit 328 passed, 1 skipped (a/t2-related.log); wider tests on both commits 185 passed (a/wider.log). Server typecheck, lint on the changed files and the strict boundary check exit 0. Merges cleanly with batch 3 (ead3169d6); all four files are identical there and on main.

## Not fixed

- launchedFrom for keyed launches: ClientLaunchService.ts:417 (file in open PR 1993).
- docs/orchestration-v2/orchestrator-mcp-server.md:355 "Launch has no retry key" is wrong (file in open PRs 1993, 2070, 2106).
  See the hand-back message for limits and the draft pull request text.
