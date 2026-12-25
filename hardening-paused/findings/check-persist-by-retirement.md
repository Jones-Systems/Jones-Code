# Skeptic check of persist-sweep1 by `retirement`

Status: IN PROGRESS. Proofs run in /home/user/wt/check-c (detached 5470b56eb; no change to jones/cleanup, storageCleanup.ts or orchestration-v2 up to main 8f3a892bc).
End-to-end script: check-c apps/server/src/zzCheckDeletion.test.ts (scratch). Logs: /tmp/claude-0/s/643001522561/scratchpad/lifecycle/check/.

## F1: bug confirmed, but the fix does not deliver on a real server

- End to end (real orchestrator, session manager, effect worker, purge, StorageCleanup, Git; only the provider is fake):
  | case | main | with F1 fix |
  | no session | removed | removed |
  | live session, no runtime-use journal | failed, original_birth_or_deletion_command_unavailable | removed |
  | live session, server-owned database (what server.ts:1769 sets up) | failed, original_birth_or_deletion_command_unavailable | STILL failed, workspace_runtime_use_retirement_unconfirmed |
  | no session, server-owned database | removed | removed |
- Why: on a real server every session open reserves a jones_workspace_runtime_uses row (RuntimeUseOpenGuard.ts). It is retired only with producer proof (RuntimeUseLifetime.retireIfComplete returns when tickets.size === 0), and the only caller of beginProducer is CodexAdapter.ts:3262. So Claude, Cursor, ACP, Pi, Muse and OpenCode uses stay `pending` for good, and DeletionAdmission.ts:188 refuses. Those are exactly the providers F1 names.
