# accounts sweep 1

`echo "$CLAUDE_EFFORT"` -> xhigh

Status: phase 1 done. The worktree /home/user/wt/accounts is unchanged (HEAD 5470b56eb, clean).
I tried each proposed fix in the worktree, ran it, saved the diff to scratch and restored the files. No lint or typecheck was run on those diffs.

Order of value: A1, A2, A4, A3, A5. Suggested grouping: A2+A3+A4 (wrong account or settings), A1 (probe cost), A5 only if there is room.

Baseline before any change: 17 test files, 354 tests passed (accountRouting, codexFailover, providerQueue, ProviderAuthService).

Fix trials:

- `/tmp/claude-0/s/770697517476/scratchpad/accounts/proposed-a1a-a2-a3.patch` (A1 double probe only, A2, A3): the scratch tests that failed now pass (5/5), and
  CodexFailoverAdmission, ClaudeDriver and threadContentEvidence tests pass (60/60). The A1 cache is not in this patch and was not tried.
- `/tmp/claude-0/s/770697517476/scratchpad/accounts/proposed-a4.patch`: selectAutoAccount.test.ts passes (29/29); see A4 for what it does not cover.
- `/tmp/claude-0/s/770697517476/scratchpad/accounts/proposed-a5.patch`: usageLimits.test.ts passes (5/5) and the proof script shows the window gone at the first probe after 6 hours.

## A1. thread_read and task_status on an Auto-routed thread probe every account, every time (and twice for contentEvidence reads)

- Severity: medium-high (performance / reliability; also account-side request volume)
- Files: `apps/server/src/jones/accountRouting/AccountRoutingControlService.ts:443-475` (`advisory`, jones-owned);
  callers `apps/server/src/mcp/OrchestratorMcpService.ts:1835, 4450, 5404, 5493` (jones change in shared file)
- Trigger: an agent calls `t3_thread_read` or `t3_task_status` for a thread that has a row in `jones_auto_account_bindings`
  for its current instance (every Auto launch writes one). Reading a finished or settled thread counts too.
- Effect: each call runs `previewRoutingPolicy` -> `observeRoutingAccounts`, which starts a native Codex app-server (or Claude CLI)
  for every enabled instance of the family, does the network quota/model reads, and waits for the slowest one up to the 45 s pool deadline.
  There is no cache and no sharing between concurrent reads. A `contentEvidence` read does all of it twice (once for sizing, once for the reply),
  so one hung account makes that read take up to 90 s. The only output is the advisory `routingStale` flag.
- Proof 1: `/tmp/claude-0/s/770697517476/scratchpad/accounts/c1-advisory.ts` (real AccountRoutingControlService, 4 accounts, 300 ms synthetic probe):
  read 1: 311 ms, native probes so far 4 / read 2: 306 ms, 8 / read 3: 306 ms, 12 / read 4: 305 ms, 16 / read 5: 306 ms, 20
- Proof 2: `/tmp/claude-0/s/770697517476/scratchpad/accounts/t/c1-double.test.ts` (real OrchestratorMcpService.readThread):
  FAIL "expected { plain: 1, contentEvidence: 2 } to deeply equal { plain: 1, contentEvidence: 1 }"
- Proof 3: `/tmp/claude-0/s/770697517476/scratchpad/accounts/c1b-concurrent.ts`: "8 concurrent reads: 32 native probes, peak 32 at once" (the pool limit of 4 is per call, not per server).
- Smallest fix: (1) in OrchestratorMcpService.readThread read the advisory once and use it for both sizing and the reply;
  (2) share one result per (project, selection, runtime mode, cwd) for a short time (about 60 s) with in-flight joining. Existing tests in
  `selectAutoAccount.test.ts:736-769` call `advisory` repeatedly with changed probes and no clock movement, so the memo has to sit where MCP
  reads it (the `routingAdvisory` wrapper, better a small jones-owned helper next to `advisory`), not inside `advisory`.
  Launch selection must stay uncached (it is documented as fresh evidence).
- Files: OrchestratorMcpService.ts (hook), a jones-owned module under `jones/accountRouting/`, tests in `selectAutoAccount.test.ts` or `threadContentEvidence.test.ts`.
- PR-overlap: #1978, #1993 and #2054 edit other parts of OrchestratorMcpService.ts; none adds a cache. Confidence: high (behaviour), medium (exact cache place).

## A2. A Claude instance with its own HOME is routed and mode-checked with the server user's settings, not its own

- Severity: medium (wrong settings source for an account: refuses a good account, or admits one whose own settings forbid the mode)
- File: `apps/server/src/provider/Drivers/ClaudeDriver.ts:175-177` (`customHome`). The line is upstream, but Jones added per-instance `HOME`
  (`resolveClaudeUserHome` / `usesClaudeHostConfig` in `Drivers/ClaudeHome.ts:20-37`) and changed only the adapter
  (`ClaudeAdapter.ts:7202-7204`) to the new rule. The driver comment still says "same rule as the adapter"; it no longer is.
- Trigger: a Claude instance whose environment sets `HOME` (a second account in its own home) with no homePath/CLAUDE_CONFIG_DIR.
  `customHome` is false, so the SDK's "user" settings source (the server user's `~/.claude/settings.json`) is read for that instance in
  Auto routing (`observe` -> `readNativeClaudeRoute`), in `runtimeModeLimitsForCwd`, and in the saved model-route key.
- Effect: (a) an env/apiKeyHelper/base-URL or disabled mode in the server user's settings makes Auto drop the second account as
  `settingsOverride`/`modeUnsupported`, and the UI shows a mode limit it does not have; (b) the second account's own
  `disableAutoMode` / `disableBypassPermissionsMode` is not seen, so Auto admits it and the adapter (correct rule) refuses or downgrades at start.
- Proof: `/tmp/claude-0/s/770697517476/scratchpad/accounts/t/a2-home.test.ts` (real ClaudeDriver and SDK resolveSettings; control = same layout via `homePath` passes):
  own HOME -> `hostSettingsOnly: { route: "settingsOverride", fullAccess: "modeUnsupported", limits: [{mode:"auto",reason:"user-settings"}] }` (expected identityMissing/identityMissing/[]),
  `accountSettingsOnly: { fullAccess: "identityMissing", limits: [] }` (expected modeUnsupported / [{auto,user-settings}]). Tests 1 failed | 1 passed (control).
- Smallest fix: `effectiveConfig.homePath.trim().length > 0 || !(yield* usesClaudeHostConfig(processEnv))` in ClaudeDriver.ts (import from ./ClaudeHome.ts).
- Files: ClaudeDriver.ts, one case in ClaudeDriver.test.ts. PR-overlap: #1989 and #2011 change other lines of ClaudeDriver.ts. Confidence: high.

## A3. Codex failover refuses a healthy seat-plan account because its separate monthly credit limit is spent

- Severity: medium-low (jones-owned). `apps/server/src/jones/codexFailover/CodexFailoverAdmission.ts:55-60` (`selectionsAdmitted`)
- Trigger: the target Codex instance is on a seat plan that reports `individualLimit` with 0% remaining while its 5-hour and weekly windows still have room.
  `codexRateLimitsToWindows` publishes that as a window with id `individual`, 100% used, reset in the future. The check looks at the raw window list.
- Effect: the account is skipped. If it is the only other compatible account, failover is recorded as `exhausted` and the run stays failed although a usable account exists.
  The shared `exhaustedUsageWindow` check uses `planUsageWindows`, whose comment states the rule: "Seat-based Codex plans spend credits only after their plan windows.
  An empty credit balance is a hard limit only on plans without those windows" (`packages/shared/src/usageLimits.ts:30-40`).
- Proof: `/tmp/claude-0/s/770697517476/scratchpad/accounts/t/a3-credit.test.ts`: `exhaustedUsageWindow(target)` is undefined (usable), but
  `selectCodexFailoverTarget` -> AssertionError: expected null to be 'codex_B'.
- Smallest fix: `planUsageWindows("codex", provider.usageLimits?.windows ?? []).some(...)` in `selectionsAdmitted`; add a row to `CodexFailoverAdmission.test.ts`.
- PR-overlap: none on this file. Confidence: high on the behaviour, medium on how often such accounts occur.
- Related, not proposed as a fix (policy, for the owner): Auto routing (`accountRouting/codexEvidence.ts:101-106,187`) also treats any credit limit as a reason not to
  trust the account: `/tmp/claude-0/s/770697517476/scratchpad/accounts/a3b.ts` prints eligible with no credit limit, `unknown` with 80% credits left, `blocked` with 0% left, all with
  `ordinaryUsageAllowed: true` and 90% of the week left. An existing test requires `spendControlReached` to block, so this looks deliberate.

## A4. "routing exclude <instance>" / "burn <instance>" without a project can act on the account that instance used to be signed in to

- Severity: medium (wrong account; jones-owned). `apps/server/src/jones/accountRouting/AccountRoutingControlService.ts:275-331` (`resolveAliases`),
  using `accountBindingStore.ts:75-85` (`listAccountKeys`).
- Trigger: an instance ran Auto work while signed in to account A (row in `jones_auto_account_bindings`), the owner then signs that instance in to account B, and
  a policy edit names the instance or its label without `context`. `context` is optional in `t3_account_routing_update`, and `t3 routing exclude|burn|phases` only sends it when both
  `--project` and `--model` are given. The same fallback is used with `context` when that instance's probe fails (line 291 falls back to the stored key for any instance missing from `live`).
  The proof uses Claude; the code path is shared by all Auto families, but I did not run it for Codex or Antigravity.
- Effect: the alias silently resolves to A's key. `exclude` succeeds but Auto keeps launching on B, the account the owner just excluded. `burn` saves a rule for A,
  so every Auto launch of the family is refused. The reply only holds digests, so nothing shows the mismatch. (Once both keys are in the table the edit fails as "ambiguous", which is safe.)
- Proof: `/tmp/claude-0/s/770697517476/scratchpad/accounts/a4-alias.ts` (real control service, store, selector):
  1. first Auto launch: claudeAgent (old-login)
  2. instance signs in to new-login; Auto launch: claudeAgent (new-login)
  3. "exclude claudeAgent" saved {"exclude":["old-login"]}; Auto launch now: claudeAgent (new-login)
  4. "burn claudeAgent" saved phases [["old-login"]]; Auto launch now: refused: no_available_allowance
  5. control, exclude with project/model: {"exclude":["new-login"]} -> claudeAgent_1 (other-login)
  6. (`/tmp/claude-0/s/770697517476/scratchpad/accounts/a4b-alias.ts`) exclude with project/model while that instance's probe fails: {"exclude":["old-login"]} -> next launch claudeAgent (new-login)
- Smallest fix (tried, `proposed-a4.patch`): with `context`, resolve instance IDs and labels only from the live observation; without it, use the stored key unless the Codex snapshot's
  account id (`auth.workspaceId`, the identity failover already uses) says the login changed. Exact account keys keep working. Step 6 is then refused with the existing "unknown or ambiguous" error.
  Not fixed by it: steps 3 and 4 for Claude without `context`, because the Claude snapshot has no organization to compare with. Options: require a project and model for Claude aliases, or
  return the instance each key was matched to. Existing tests do rely on aliases with no context for an unchanged login (`selectAutoAccount.test.ts:1080`), so a blanket refusal would break them.
  Trade-off: with `context`, naming an instance that was dropped for that model (for example model not offered) is refused too, where today the stored key is used.
- Files: AccountRoutingControlService.ts, one case in selectAutoAccount.test.ts.
- PR-overlap: none. Confidence: high on the behaviour; the Claude half of the fix needs a decision.

## A5. A streamed usage window that has no reset time stays at 100% indefinitely when the CLI cannot report usage

- Severity: low (jones change in a shared file). `packages/provider-core/src/server/usageLimits.ts:176-196` (`resolveUsageLimitsAfterProbe`, the "Jones:" branch).
- Trigger: a Claude sign-in whose usage probe answers "unsupported" receives a `rate_limit_event` with status `rejected` and no `resetsAt`
  (optional in the SDK type; `claudeRateLimitEventToUpdate` then publishes 100% without a reset). Later `allowed` events without a percentage produce no update, so nothing lowers it.
- Effect: `window.resetsAt === undefined` counts as "still current" at every probe, so `exhaustedUsageWindow` keeps saying exhausted. Its callers then move new threads to the configured
  fallback model (`packages/shared/src/usageLimits.ts:173`) and background text generation to another instance (`TextGeneration.ts:127`), until the server restarts or a later event changes the
  window. Delegation holds are not affected: `DelegateLaunches.ts` needs a finite reset. Effects read from the callers, not run end to end.
- Proof: `/tmp/claude-0/s/770697517476/scratchpad/accounts/a5-stale-window.ts`: after 6 hours, 7 days and 30 days of probes the `five_hour` window is still
  `usedPercent: 100` and "exhausted: five_hour".
- Smallest fix: for a window without `resetsAt`, keep it only while the time it was seen plus `windowDurationMins` is after `probed.checkedAt` (tried, `proposed-a5.patch`).
- Files: usageLimits.ts, one case in usageLimits.test.ts.
- PR-overlap: #1972 / #2087 edit `applyUsageLimitsUpdate` in the same file, not this branch. Confidence: high on behaviour; unknown how often Claude omits the reset.

## Low observations (read in the code, not run; no fix proposed)

- `CodexFailoverStore.pruneDecidedEvidence` has no production caller, only tests. Failover evidence and step rows are never pruned. Growth is one small set of rows per failed Codex turn.
- `providerQueue.ts` treats a malformed `refresh-state.json` as unavailable until someone removes the file. Tests show the fail-closed choice is deliberate and writes are atomic, so only outside damage triggers it.
- A Codex instance that sets only `HOME` (no homePath, no CODEX_HOME) still gets the server user's `~/.codex` from `resolveCodexHomeLayout`. This is upstream behaviour and HOME isolation is not documented for Codex.
- One hung account delays each Auto launch until its probe times out (20 s Codex, 25 s Claude, 45 s for the pool). This is the designed bound.

## Suspected, then dropped

- Failover treating a 100% window without a reset as available: an existing test requires it (CodexFailoverAdmission.test.ts:292-299); the cost is one failed hop.
- Claude limit notice times: checked midnight, noon, year end, both DST changes and a just-passed time with `/tmp/claude-0/s/770697517476/scratchpad/accounts/t1.ts`; all correct or deliberately unknown.
- Claude model-scoped limits missing their key; ISO string comparisons; fleet identity and capability probes without timeouts: all sound.

## Examined and found sound

Read in full or for the Jones diff: account identity digests (missing is never equal), usageIdentityFence and its use in managedProvider, seconds/milliseconds conversions, Claude organization fence and
its generation-checked cache, companion usage, fleet identity (10 s timeout, bounded output), Claude capability probe (timeout and abort), credentialChangeLanes, ProviderAuthService sign-out,
sign-out deadline, reactive limits, phase latches, codexPrePromptFailover, providerGoal, antigravity fingerprint and the two-line antigravityAuthSupport change, auth readiness, account bindings,
CodexHomeLayout, Codex reset times and window merging, CodexFailover evaluate/react/continue ordering, restart recovery, queued overrides and their clearing on an owner selection, selectionAdmission.

## Not covered

- Real provider CLIs: no Codex binary here, so A1 uses a synthetic 300 ms probe. The probe counts are real; the true cost per read is not measured.
- PR #1949 (test kit only) was not read. PRs #1978, #1958, #2101 and #1972 were; none fixes A1 to A5.
- The rest of antigravityAuthSupport.ts and AntigravityAuth.ts (upstream), Windows and macOS branches, and the web settings UI for routing beyond which calls send `context`.
- Whether tests in the area can pass without asserting anything: only searched for skipped tests; the skips found depend on platform or on running as root.
