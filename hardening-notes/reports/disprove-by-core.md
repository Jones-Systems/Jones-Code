# CORE: attempt to disprove L1, L5, T5, T3 (IN PROGRESS)

## L1 notes so far

- Batches go only to Codex and Claude sessions (jones/orchestration/QueuedSteerBatch.ts validateQueuedSteerBatch). Claude's steerTurn returns once the message is offered (ClaudeAdapter.ts:19165-19375). Codex's is capped at 30 s (jones/orchestration/LateSteer.ts:13). So "minutes" cannot happen for a batch. The code comment about minutes is about Cursor, which never receives a batch.
- interrupt-owned over a plain steer: a delegated child on Cursor can hold it for minutes; reachable by reading.
- Interrupt and steer share no lock below the outbox (ProviderSessionManager.ts:5699, interruptTurn), so the outbox rule is the real gate.
- "Requeued like a plain steer" in the lifecycle report is wrong for a user Stop: Orchestrator.ts (requeueUnreadSteers) DROPS user steers on Stop and writes a notice asking to resend.
- Open question: a batch still PENDING when Stop overtakes it. Its items already read "completed" and nothing marks them unread. Being tested.
