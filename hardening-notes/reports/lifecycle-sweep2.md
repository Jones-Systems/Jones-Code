# LIFECYCLE sweep 2 (in progress)

CLAUDE_EFFORT: xhigh

## Item 1: DROPPED, deliberate design

- There is no startup recovery for armed `jones_start_refusal_holds`, and that is intended. PR 981, which added the table, says "Replays and startup do not release held/armed work", and `jones/startRefusal/Orchestrator.integration.test.ts:1289` "restart leaves armed work held and completes only an already consumed offer" pins it.
- The next accepted start re-arms and releases the hold (`Store.ts:463`, `state IN ('held','armed')`), so the result is delayed, not lost.
- This also bears on W1 in wakeups-sweep1.md: PR 984 built the peer-wake holds as the sibling of 981 with the same rule ("preserving the answer until a later accepted Codex start passes the admission probe"). Fixing W1 alone would make the two behave differently, so W1 needs that decision checked first.

## S1. A goal checkpoint can leave its thread refusing every later message

Severity high by effect, low by how often (only threads whose agent used `t3_thread_continuity`). Confidence: high on behaviour, medium that it is unintended.
Paths under /home/user/wt/lifecycle/apps/server/src/.

- S1a, any provider: `jones/goals/continuity/GoalContinuity.ts:545-546`. A goal that was closed (or abandoned) makes `requirementFor` return hold "terminal". `ProviderTurnStartService.ts:1919` then refuses the thread's next start.
- S1b, every provider except Codex: `ProviderTurnStartService.ts:1920-1924`. Starting a goal record is enough: "required" plus a provider without recovery support is refused.
- The user sees "Goal continuity requires attention ... No provider work was started" on every message. Nothing in the app releases it: the tool needs a live run of that thread, or an outside owner MCP client.
- Contradicts docs/user/portable-handoffs.md:49-59, which invites both uses and names only an uncertain recovery delivery as a hold.
- Also from reading: after a close, the next Codex compaction in the same run interrupts the turn (`recordRecoveryTransition` refuses "terminal", `CodexRecovery.ts:233`).
- Tests (uncommitted, fail): `jones/goals/continuity/GoalContinuity.test.ts` "a goal ended with close / abandon lets the thread's next message start" (`expected 'terminal' to be undefined`); `jones/goals/continuity/readerAdmissionStart.testkit.ts` "a goal checkpoint on a provider without recovery does not block its messages" (run through ProviderTurnStartService.test.ts; got the refusal item).
- Trial fix, about 12 lines, patch at <scratch>/lifecycle/trial-S1.patch (reverted): treat an ended goal as absent in requirementFor, prepareRecovery and recordRecoveryTransition; drop the unsupported-provider clause. All three cases and the 15 affected test files passed, apart from my L5 test. So no existing test pins either hold. Detached goals stay held (pinned by a test).
