# persist, sweep 1

CLAUDE_EFFORT=xhigh. Worktree /home/user/wt/persist, HEAD 5470b56eb (= origin/main at start). Line numbers are main's.
Scripts: /tmp/claude-0/s/643001522561/scratchpad/persist/ (S below). All trial changes as one patch: S/trial-all.patch.

## Findings

### F1 HIGH, wrong logic: a deleted thread's worktree is never cleaned if its session was live at deletion

- Where: apps/server/src/jones/cleanup/DeletionAdmission.ts `readBinding` (query near 317-322): takes the NEWEST `thread.deleted` row and refuses when `command_id` is null.
- Trigger: `worktreeOnDelete` on; thread deleted while a session is live on a provider with `supportsMultipleProviderThreadsPerSession: false` (Claude, Cursor, ACP, Pi, Muse, one OpenCode mode). `thread.deleted` is written first; detach then appends release events with no command ID; the purge (ProjectionMaintenance.ts ~1063-1077) rewrites the newest of those into a second `thread.deleted` with a null command_id.
- Effect: `original_birth_or_deletion_command_unavailable` on every sweep; reported failed, folder stays.
- Evidence: new test "the purge's rewritten stream head cannot hide the original deletion event" (real `purgeDeletedThread`, hand-inserted release event) fails on main with that reason, passes with the fix. S/purge.ts shows the same through the real EventSink; PURGE_FIRST=0 admits. An instrumented real `detach` run confirmed the release events and their null command IDs. NOT run: one end-to-end delete through a live provider and a sweep.
- Fix: `AND command_id IS NOT NULL` in that query. Touches DeletionAdmission.ts and its test.
- Limit: the daily pruner (events older than 1 day) drops the original row once it is not the stream head. A worktree kept past that (uncommitted work, say) still fails closed. That is documented as deliberate (EventLogPruning.test.ts:87, DeletionAdmission.test.ts ~676), so it is an owner decision, not part of this fix.
- PR overlap: none on the file. #2000 does not fix it.

### F2 HIGH/MEDIUM, repeated work and permanent growth: every sweep re-observes every completed deletion

- Where: apps/server/src/storageCleanup.ts ~1561-1577.
- Trigger: any completed deletion, every sweep (hourly, on each thread.deleted, on some session stops, on settings changes).
- Effect per completed deletion per sweep: 4 git reads, one writer transaction that decodes the whole runtime journal (F3), one permanent row (triggers forbid delete).
- Evidence: test "qualifies deleted worktree cleanup with %s" with two extra runs: 2 cases fail on main (qualifiedDeletions 3, expected 1). S/resweep.ts, 20 completed deletions, 40 registered worktrees, real git list: 19,001 bytes per row; git 14-18 ms; writer time per deletion per sweep 7 ms at 0 uses, 271 ms at 500, 824 ms at 2,000 (137 ms at 2,000 with F3's fix). Calculated, not measured: 100 deletions x 24 hourly sweeps is about 45 MB a day.
- Fix: `readTarget` returns `completed: true` for a completed row; the sweep returns early. Touches DeletionAdmission.ts, EventSink.ts (type only), storageCleanup.ts, storageCleanup.test.ts.
- Not fixed by it: an `unknown` removal is still re-observed, and still adds a row, every sweep (by reading).
- PR overlap: storageCleanup.ts held by #2000 (changes the adjacent observe line, still observes completed ones), and by #2087 #1967 #1961 (other hunks, ~2494 on). EventSink.ts held by #1459; its hunks (main lines 144, 517, 2096, 2589) do not touch the type at 288.

### F3 MEDIUM/HIGH, slow path growing with history: the runtime journal is read with 2N+1 queries inside the writer transaction

- Where: apps/server/src/jones/cleanup/RuntimeUseStore.ts ~265-287 (`inventory`, `pending`). Callers: `validateBinding` (14 calls in one successful deletion, counted) and ScratchCleanupAdmission (twice per classify).
- Trigger: journal size; one permanent row per provider open per effect, plus terminals and attachments.
- Evidence (S/uses.ts): 500 uses 240 ms, 2,000 780-1,010 ms, 8,000 ~3,100 ms per call. Another writer waited 754 ms at 2,000 and 4.3 s at 8,000. How many uses real installs hold is unknown: live state was not read.
- Fix: two bulk queries grouped by use_id, same decoding and failures: 2,000 uses ~170 ms, 8,000 ~700 ms. Still linear. Touches RuntimeUseStore.ts only.
- PR overlap: none.

### F4 MEDIUM, a removal that ended `unknown` cannot be closed after its deletion event is pruned, and it blocks project deletion

- (a) Proven bug. `qualify` (DeletionAdmission.ts ~599) runs the full `validateBinding`, which needs the original `thread.deleted` row byte for byte. After pruning, recording that the folder is gone fails with `original_deletion_event_changed`. Test "a pruned deletion event cannot keep a removed worktree reserved" fails on main with that reason. It uses the repository's prune testkit, whose keep rule I compared with the real `pruneEvents`. Needs a later event on the deleted stream and more than a day between start and the folder going away.
  Trial fix: qualify skips only the deletion-event check (it records a readback, removes nothing); start, revalidate and checkRetained keep it. This loosens a deliberate guard, so it needs an adversarial check before a PR.
- (b) Owner decision. While the row is open, `project.deleted` is refused with only "Project store operation 'apply' failed" (DeletionWriterFence; S/stuck.ts: fails while unknown, succeeds once completed). Removal is never retried, by design. Guarded streaming writes go from 2.2-2.4 to 2.65-3.0 ms.
- PR overlap: none on the file; #2000 only reports the leftover.

### F5 MEDIUM, owner decision (needs a migration): a reused worktree path can never be cleaned again

- Where: `jones_deletion_worktree_admissions.worktree_path` is UNIQUE and rows are permanent; `readTarget` and `start` refuse with `another_original_worktree_operation_retained`.
- Trigger: a second deleted thread at the same path. Managed paths are named from a hash of git common dir + branch (GitVcsDriverCore.ts ~11209-11236), so the same branch name in the same repository gives the same base name.
- Evidence: S/reuse.ts: first removal completed, second thread refused by both calls. Not run through the sweep or a real worktree creation.
- PR overlap: none found.

### F6 LOW, owner decision (needs a migration): unindexed `state!='completed'` read

- `jones_deletion_worktree_admissions` is scanned on each guarded event write and outbox enqueue. EXPLAIN: SCAN using the autoindex. 100 rows 0.013 ms, 1,000 0.87 ms, 3,000 2.4 ms. A partial index would fix it.

### F7 LOW/MEDIUM, owner decision: scratch-folder cleanup can never remove anything in production

- No non-test layer provides `ScratchCleanupExclusion` (grep). `ScratchCleanupAdmission.remove` still runs the full classify for each eligible folder each sweep. F3's fix cuts that cost.

### F8 LOW, by reading: `t3 doctor` legacy-database removal fails while the service runs

- DatabaseMaintenance.ts `removeLegacyDatabase` ~476 takes the ownership lock; caller cli/doctor.ts:228 can run it just after the service restarts. The refusal itself is asserted (DatabaseMaintenance.test.ts ~612).

### F9 LOW: latest created/deleted event lookups scan the thread's stream

- ApplicationBirth.ts:17; DeletionAdmission.ts 229, 322, 326. EXPLAIN: idx_orch_events_stream_sequence. 3.8 ms on a 9,000-event thread, 0.009 ms on 25 events. Not worth a change alone.

## Uncommitted in the worktree (nothing committed or pushed)

Tests: storageCleanup.test.ts (F2), jones/cleanup/DeletionAdmission.test.ts (F1, F4a).
Trial fixes: jones/cleanup/DeletionAdmission.ts (F1, F2, F4a), jones/cleanup/RuntimeUseStore.ts (F3), orchestration-v2/EventSink.ts and storageCleanup.ts (F2).

## Checks

- Typecheck (`vp run --filter t3 typecheck`): no errors printed. vp fmt run on the six files.
- Lint on the six files: exit 0. `check-boundary.ts --strict`: exit 0.
- With all trial fixes: DeletionAdmission, DeletionWriterFence, DeletionGroupWitness, RuntimeUseStore, EventLogPruning tests: 77 passed. storageCleanup.test.ts: 199 passed (199 s).

## Checked and rejected

- A repeated open of the same effect being refused: deliberate, tested (RuntimeUseManager.test.ts ~1776).
- An issued removal start only being observed after a restart: deliberate, tested.
- Foreign keys blocking pruning: no table references the event, outbox or projection tables.
- readAgentEvents eventId lookup: uses the unique index.
- Null session cwd crashing `overlaps`: contract requires a non-empty cwd.
- Imported-history digest over SELECT *: an upgrade adding a column between accept and claim would refuse the start with transcript_source_changed; fail closed, narrow window, not reproduced.

## Coverage

Read fully: persistence/ Sqlite, DatabaseStorage, DatabaseMaintenance, initializeV2Database, databaseMigrationHead, OrchestrationEventStore (from 240 plus the diff), reconcileV2PreviewMigration, Migrations.ts logic; jones/persistence/ JonesMigrationGuard, migrationHistory, historyMaintenancePreflight, settlementCompactionPreflight, JonesTablePresence, EventLogPruneBoundary, PeerLinkSourceReadGrants, migrationTemplateStore, migrations 102 104 105 135 151 166 192; jones/importedHistory non-test files; jones/cleanup non-test files except those below.
Skimmed: storageCleanup, EventSink, ProjectionStore, ProjectStore, EffectOutbox, ProviderSessionManager, ProjectionMaintenance, ThreadDeletion, EffectWorker, cli/doctor; migrationTemplate.ts (first 300 of 547 lines).
Not covered: jones/cleanup/sharedAdmission/* (import graph only); RuntimeUseCreationProtocol and RuntimeUseCreationSchema; Jones migrations 001-006, 100, 101, 103, 106-202 other than those listed, 205.
