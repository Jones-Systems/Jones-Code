# Provider constraints

Orchestration records intent and state without knowing which provider runs a thread. Provider
protocols, account ownership, permissions, and capabilities belong at the
[adapter boundary](../../packages/provider-core/src/server/ProviderAdapter.ts). Normalize there
instead of spreading provider checks through orchestration and clients.

A driver kind identifies an integration; an instance identifies one configuration and account
lifecycle. Route work by instance, so two accounts using the same driver do not share mutable
session or catalog state. For a new driver, start with [adding a provider](./adding-a-provider.md).

## Process and account isolation

The `opencode` driver probes the installed version and runs the 1.x or 2.x runtime. OpenCode's MCP
registrations are directory-scoped, while T3's MCP connection is thread-scoped, so threads in one
directory must not share one T3 MCP entry.

- **1.x** uses one T3-managed chat server per thread, so threads cannot replace each other's
  connection. Catalog and text-generation work can share the
  [instance-owned helper](../../packages/provider-opencode/src/server/OpenCodeServerOwner.ts), which closes
  after an idle period. See the [1.x adapter](../../packages/provider-opencode/src/server/adapter.ts).
- **2.x** serves every directory from one
  [server per instance](../../packages/provider-opencode/src/server/v2/OpenCode2Server.ts). Each thread
  registers its own `t3-code-<thread>` MCP entry, and session permission rules deny every other
  thread's entry. See the [2.x adapter](../../packages/provider-opencode/src/server/v2/adapter.ts).

External OpenCode servers remain externally owned and can require an external restart to pick up
configuration changes. OpenCode stores "always" approval grants for the whole project. Automatic
full-access replies use `once` so they cannot widen a supervised thread's permissions on a shared
server. On 2.x, a session-wide approval also replies `once` and becomes T3's own rule on that session.

Pi runs the user's own `pi` install in RPC mode and owns native extension, package, and project
trust discovery. T3 injects only its namespaced MCP bridge, so a Pi session behaves as it does in
the Pi TUI. Pi session files back native resume, rollback, and same-instance thread forks.
Forks use Pi's CLI in the destination directory because RPC session switching retains the source
session's cwd. Provider switches still use portable handoff summaries.
See the [adapter](../../packages/provider-pi/src/server/adapter.ts).

Antigravity separates account profiles per instance while sharing installed executables across the
environment. It forces file-based credential storage because the native macOS keychain entry would
otherwise be shared across instances. The launch environment removes ambient Google credentials,
so an instance cannot silently use another account or billing project. The profile shares
user-global skills and rules from the server user's real `~/.gemini`. MCP server configuration,
hooks, and credentials stay private to each profile.
See [profile isolation](../../apps/server/src/provider/antigravityAuthSupport.ts).

The [Antigravity installer](../../apps/server/src/provider/AntigravityInstallation.ts) outlives
client connections and provider-instance rebuilds. Releases are immutable, with an atomic pointer
selecting the version for new processes. Running processes hold leases on their version. Updates
and removal must respect those leases instead of replacing executables under a running agent.

## Codex account failover

Codex Auto can replace the first account once when a fresh launch proves
the prompt never reached the outgoing queue. The queue offer ends the
60-second start budget and starts the independent 600-second acknowledgement
wait. Even an explicit rejection after that offer cannot authorize resending
the prompt. The replacement keeps the same run and records a new attempt,
provider thread and Auto binding together under the original start claim.
A verified subscription limit applies to every alias until reset, or for
five minutes when the reset is unknown.

An attributed native usage-limit or availability failure can continue on another enabled,
compatible Codex instance. Compatibility must prove shared native history; a matching driver
alone is insufficient. Saved thread defaults and the failed run's captured model/options have
separate ownership: the switch preserves the former, while the continuation preserves the
latter. Neither changes Claude behavior.

The durable evidence and switch step bridge crashes between the failure, saved-selection
change and continuation. The continuation's transaction revalidates selection revision and
live admission before committing queue overrides. Only queued sends with recorded proof of
inherited intent follow the switch; explicit selections and older unmarked runs remain fixed.
The transaction rewrites each following run's selection and its message's `updatedAt`, so
clients show the account it will use and an edit that never saw the move is refused.

`jones_message_account_choices` records whether a message's account was picked or inherited when
it was sent or edited, keyed by message, because a steered or returned message has no queued run.
Each run of a returned batch takes the choice of its own message. Cleanup after 30 days skips
messages that still wait. Migration 229 fills it from the inherited markers earlier builds kept for
queued runs.
`queued-run.edit` carries that fact as `modelSelectionExplicit` and its base version as
`basedOnUpdatedAt`. Never derive the choice by comparing selections. Clients that omit both keep
the older rule: another account pins the message, and the same account keeps the stored target with
the options they sent. The table also records an edit of a message's text, context or files that
named its base version. A save without one is refused from then on. Older clients never send one, so
their own edits do not count and they can edit again.
A refused continuation leaves the saved target visible and applies the existing failure hold.

Account runtimes keep separate provider-thread records while sharing the native conversation,
so explicitly returning to an earlier account preserves its runtime-generation ownership.
Detaching a Codex session interrupts native children, so failover waits for its owned native
descendants to settle, including descendants of completed parents. Final turn-item updates
wake deferred ancestors and tell each one's parent once its limit is final. The same pending
decision holds delegated-child result delivery until continuation or exhaustion, preventing a transient failure from finalizing its parent. Startup reconciles these
decisions after native runtime recovery and before delegated-result recovery and effect workers;
evidence older than 24 hours cannot start an automatic continuation. Rejected command receipts
are terminal and never become retry permission.

Loaded Codex account transfers retain the previous writer until its exact producer exits
or its thread closes; an unsubscribe acknowledgement alone does not prove release. The detach
outbox effect finishes after capturing that obligation, so unrelated destinations can proceed;
normal preparation and manager admission still fence destinations sharing the native history
(and unknown destinations). A retired runtime remains unusable for that thread even after
cancellation, so returning to that account requires a fresh logical session behind the same
proof barrier. If idle unload clears the manager's load slot first, transfer checks each captured
writer against the attached Codex producer, including earlier conversations in the same pool.
It can join the exact idle retirement or retire a writer still attached after a rejected unload.
The destination still waits for exact retirement proof. Foreign writers remain subject to native
writer exclusion.

Codex control and startup uncertainty belongs to the affected conversation.
Known native conversations remain fenced across account and runtime changes;
unidentified creation also retains the original app thread and issuing process.
Independent conversations can continue on the same account and process. A
confirmed native open whose local binding failed retains its original result
for local publication recovery; recovery does not repeat the native resume or
the failed prompt. A refusal before dispatch or a proved non-applying protocol
rejection does not create an unknown native effect.
Completed publication proof survives a cancelled manager handoff. A later send
can finish recording the original load without repeating publication or native
work; a changed model or policy still takes the normal loading path.

Captured runtime Stop and writer retirement retain their original completion
observers after the caller stops waiting. They never retarget a replacement or
send the same stop again. Exact retirement and manager cleanup complete the
receipt; an ordinary subsequent send selects a fresh logical session while
preserving its saved native conversation. An unavailable observer or an old
completed-unknown receipt remains unknown. Shared-process thread retirement
uses its own exact closure proof without stopping healthy sibling conversations.
That proof can arrive minutes after a Codex turn ends. Run admission waits
up to 110 seconds on the same observer. If the wait expires, a later send
can rejoin the observer without repeating the retirement request.
Claude and Antigravity run one conversation per session and have no such proof, so
closing that session retires them once it also confirms that every agent process it
started exited. This covers the agent process, not a tool it detached into its own
session.

Antigravity threads can share one `agy` process, which outlives any one of them. There an
acknowledged `session/close` retires the thread: it ends the session's turn and the commands
`agy` tracks. Nothing shows that it ends native subagents, so while any may be at work, or its
records cannot be read, the switch is refused before detaching and the thread stays on
Antigravity. The only thread on a process may always leave: that stops the process, and its
exit is the proof. A refused or unanswered close still waits for the process to exit, and no
shared process is stopped for one thread.

An adapter that cannot confirm this must not claim it: a close that ignores
a failed abort proves nothing. The manager refuses to transfer a thread away from
such a source before interrupting or detaching it. The source keeps the thread, no
other session opens for it, and a queued switch stays held until that session closes.

A start refused before any provider session opened for it returns to the queue and starts by
itself. This covers a source that cannot be left yet, a writer still releasing the thread, a
restart or control hold, an unreadable continuity check and a busy shared folder. The server
looks again when the source reports that work or its session ended, and at least once a minute.
Time alone never starts a message whose blocker the server can read. After 30 minutes, a
server restart, an edit, an archive or a switch to another provider, the message stays held
until the user resumes it. A held goal always needs the user. Once any pass of a start has
opened a session, the message may have reached the agent, so no later refusal parks it or sends
it again. That covers the second pass that picks up a native fork, and every retry or re-claim
of the start's outbox row. Subagents and scheduled runs fail at once, because their parent or
schedule has to hear of it. So do delegated results and notices, which their sender offers again.
So does the message failover continues a run with. When failover moves a waiting message to
another account, its wait goes on. A steer that returns unread during a wait follows the waiting
message, unless its run failed: then the failure holds it.

A detach acts only on the agent its command was accepted for. If a newer agent has
since loaded on the same session, that agent is neither interrupted nor detached.

A restart whose interrupt or detach fails holds the thread. Each later start checks again
for a recorded stop or a late retirement of that exact runtime, or for that runtime's own
exclusive session having closed with every process exited. After a failed interrupt, the
old turn's recorded end also counts. Nothing else clears the hold.

If the detach failed before it began, the agent the user left is still running. After two
minutes the server repeats that exact detach once. This applies only to a session that
serves one thread and can prove its processes exited, so a shared Codex process is never
stopped for one thread. The hold still waits for the proof.

A session whose event stream died must not hold its thread. Its finalizer still
stops the native processes; after a proven exit it waits only briefly for
final events the lost consumer will never confirm. An exit proven after the
finalizer gave up still completes the retirement, and with it any sign-out or
background work that close was holding. The next run waits for that
closure within the same 110 seconds, whichever provider it selects. An exit
that is never proven keeps the fence.

A switch that opens a new conversation from the transcript shares no native
history with the previous writer, so it needs proof only that the thread is
detached from that writer. If the destination's shared Codex process refuses
new conversations over another conversation's unconfirmed start, the new one
gets its own process.

## Setup must not happen as a health-check side effect

Opening a provider session can start MCP servers, run hooks, or launch a login browser.
[Kiro's check](../../packages/provider-kiro/src/server/status.ts) does not list models while signed
out for this reason. Antigravity likewise reserves authenticated catalog sessions for
explicit setup or model refresh; background checks use initialization only.

[Antigravity sign-in](../../apps/server/src/provider/AntigravityAuth.ts) belongs to the initiating
T3 auth session. The client carries the return URL back to the environment because the provider's
loopback listener may be on another machine. Forward only the callback for the owned pending flow;
a successful callback HTTP request is not proof that provider authentication finished. The native
process owns token exchange and storage.

Managed ChatGPT sign-in for a remote environment can finish on a local primary. The
[primary handoff](../../apps/server/src/provider/CodexChatGptHandoff.ts) uses an ephemeral
credential store and the destination's environment ID. It exchanges and verifies the code before
transferring the issued client registration and tokens. Only the destination persists and refreshes
that session; retaining a primary refresh session would race refresh-token rotation. Without a local
primary, the client uses the remote callback completion flow.

Antigravity sign-out closes admission to new processes and stops existing processes before clearing account
metadata. Otherwise a helper or resumed session could retain the old account. Cached model lists
do not establish current access, and an authoritative empty catalog must clear the old list.

Antigravity text-generation helpers deny tool requests, but native hooks and MCP configuration can
run before the prompt. They reject profiles with such configuration before launch. Prompt
instructions and tool denial do not create a native sandbox.
See [helper constraints](../../apps/server/src/textGeneration/AntigravityTextGeneration.ts).

## Provider updates run only through the owning installer

A package manager runs only when the resolved executable's path proves it owns the install. Homebrew
and npm are proven by the real path (symlinks followed): a versioned keg or cask under
`brew --prefix`, or `<prefix>/lib/node_modules/<pkg>/` (Windows: the shim beside `node_modules`).
Native installer layouts and the global directories of pnpm, Bun, Yarn, and Vite+ may match on
either the resolved path or its real target, since those installers place real files or their own
symlinks there. Volta is proven by the package's image directory plus either its `volta-shim` link
or, on Windows, the exact cmd or bash forwarding script Volta generates; a custom script that merely
calls `volta run` does not qualify. When nothing is proven, Pi's and Grok's own updaters
(`pi update --self`, `grok update`) run instead, because each detects its installer itself; the
runner's version check catches an updater that exits 0 without updating. Claude, Codex, and OpenCode updaters only act on their own native layout, so
those providers stay manual-only unless that layout is proven. Mise is checked
first, since a `mise x` wrapper can sit at a native installer's path, and `MISE_DATA_DIR` can put
installs anywhere, so `mise which` is asked whenever mise is on `PATH`. Each driver names its fixed
mise tool; mise must resolve the binary and list it in an active install of that tool requested as
`latest`, which gets `mise upgrade <tool>`. T3 Code keeps launching the configured path, so that
path must be a shim or under the tool's `latest` link, which the upgrade repoints: a version
directory (including one `mise activate` put on `PATH`) would keep running the old binary until mise
prunes it. Everything else mise touches (fixed version paths, pinned tools, wrappers, OpenCode 1.x,
whose mise tool crosses into 2.x) stays manual-only, so T3 Code never edits mise config. Nix store installs stay manual-only too, since the store is read-only. `mise latest` supplies the version, because settings such as
`minimum_release_age` can hold mise behind npm. A Grok cask whose Homebrew prefix
cannot be verified also stays manual-only: `grok update` would install a second copy. npm updates pin `--prefix` because the
`npm` on `PATH` can belong to a different Node than the one that owns the provider. Homebrew
compares against `brew info` since casks trail npm by hours; native installs share npm's version
train, so the registry stays authoritative for them. A Chocolatey install of Claude stays
manual-only: its package directory is writable only by administrators, and `claude update` through
the shim installs a native copy elsewhere. The latest version comes from `choco search`, and the
card shows `choco upgrade claude-code` without running it.
See the [resolver](../../apps/server/src/provider/providerMaintenanceRunner.ts).

Ownership is cached per instance and re-read immediately before an update runs. The
[runner](../../apps/server/src/provider/providerMaintenanceRunner.ts) refuses when the lock key
changed since the advisory, and reports success only when the refreshed provider is still installed
with a readable, current version.

## Protocol traps

Save the Codex tier through thread configuration, then read the configuration
revision and active run, attempt, and runtime generation. Pass that evidence
to `t3_thread_apply_service_tier` on the server that owns the run. The action
reports the saved tier, the live request outcome, and any tier Codex reported
in `thread/settings/updated`. The run's captured selection remains its admission
record.

Choose `queue_continuation` to queue “Continue your work” at the ordinary turn
boundary when Codex reports that the settings method is unsupported. The queue
uses the captured saved selection and follows the thread's normal start and Stop
rules. An ambiguous native outcome produces no fallback, and a queued receipt
does not attest to the next run's effective tier.

Restart recovery reuses the saved Codex conversation and sends the recorded
continuation instruction as turn input. `thread/resume` alone does not establish
an application-owned turn, and Codex rejects `turn/start` with empty input.
The instruction retains the warning to reconcile actions interrupted by shutdown
before repeating them. Other providers keep their supported native continuation.

Codex async questions arrive as notifications and are answered with a new user message. There is
no pending RPC response to send. The
[adapter](../../apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts) persists them as
`user_input_request` turn items and runtime requests with `responseCapability: { type: "message" }`.
Their execution nodes do not block the run. Web, desktop, and mobile use their normal question
panels, and requests remain pending after a turn finishes, a provider exits, or the server restarts.

`runtime-request.respond` reads the persisted request and question item, validates required
answers, and commits the resolution and a user message in one transaction. Repeating the same
command returns its receipt without posting the answer twice. The normal message path starts or
resumes a run, queues behind active work, or steers when the adapter supports it. Blocking questions
retain the provider's live response path. Do not infer that a request has disappeared merely because
it is outside the recent history window.

When restart retires a live response effect, the answer stays resolved. The
timeline distinguishes callbacks that were never claimed from callbacks whose
delivery remains unconfirmed. Startup does not replay a callback owned by a
lost provider session.

A delegated completion wake carries a reference to a saved task result. For
providers with deferred Steer delivery, the wake stays claimed until the exact
offer is acknowledged. Recovery can send a replacement after an explicit
refusal or a proved unclaimed effect. When delivery is uncertain, the result
remains available through `task_status` and the timeline records the uncertainty.

Codex and Claude steers stay `pending` until the provider reports reading them. A refusal is saved
before anything reacts to it, and the steer is never offered again. If that save fails, the outbox
effect stays unsettled and only the save is retried. When the run ends, or at startup, a refused
steer that is still `pending` returns to its queue position, held after a restart. A read report
completes the item and cancels that return, in either order. Codex can report the read only in the
turn's closing items, so those are checked before the turn is released. When Codex never reported
the end of the turn, because it or the server stopped, a steer it was offered is cancelled with the
"Steer delivery not confirmed" notice instead of returning to the queue. A failed turn
counts as reported only when its saved error came from Codex.

An offer that may have been taken is saved as unconfirmed and gets the same notice. This includes
a lost reply, an error that does not reject the input, and a turn that failed or was stopped before
Claude read it. A missing callback cannot prove that the provider declined a message. A later
read or refusal still wins until the run ends. **Steer all** follows its first message, so a
same-account restart that carries it must include every message and attachment.

At turn end, an unclaimed single steer or batch returns to the queue even if a failed
predecessor blocked delivery. The server checks the outbox claim and the original command receipt.
Providers without read receipts can already show those messages as complete. A claimed batch waits
for the worker to restore it or settle its outcome. Losing a claimed offer before its outcome is
saved also produces a notice. Stop can interrupt the turn while the worker retries saving the
outcome. Claude waits at most two seconds for that save before reporting the steers itself.

Startup holds restored messages. Live pull request watch changes let them follow the ordinary
queue rules. While Codex decides whether to move a failed turn to another account, automatic queue
advancement waits for that decision. An existing Stop hold survives the account change.

A linked task Stop follows the original run and its attributable automatic
successors. The receiver records the scoped acceptance before dispatching
provider interrupts and stopping owned descendants. Manual restarts, newer
task births, and unrelated queued work retain their own admission. A peer
without scoped Stop support leaves the request owed.

A cancelled linked launch reconciles its original receiver evidence. An
accepted initial run binds to the task with Stop still owed. A closed launch
key fences both the first run and late admission registration, so it cannot
surface as a new approval request.

A turn-start error does not by itself show whether the agent saw the turn: a Claude session
identity rejection or ended query can also end a turn already under way. Only the adapter's
`refusedBeforePrompt` mark proves nothing was offered. Staged context is restored on that mark, and
a refusal that clears within seconds gets [one start retry](../../apps/server/src/jones/provider/prePromptStartRetry.ts)
in the same attempt. Never set the mark once a prompt offer may have begun.

A failed turn continues by itself only with proof that it ended and why. The
[policy](../../apps/server/src/jones/provider/silenceContinuation/policy.ts) accepts a confirmed
silence stop, or Claude's own result naming a temporary outage. The continuation is a new prompt
that warns about finished actions, never a replay. Its limit counts failures in the recorded run
history, so a restart does not reset it. A process that exited mid-turn stays stopped, because its
exit does not say whether a person ended it. Codex outages belong to account failover.

Native `/goal` state belongs to the provider and is mirrored on the provider thread. Codex starts
the next goal turn on its own milliseconds after the last one completes, so the
[adapter](../../apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts) keeps the run open
and adds that turn to it. One run can therefore own several native turns. `/goal` commands that
start no Codex turn settle on a provider turn without a native ref, which native rollback must
not count. Claude's SDK mode emits no goal events; its adapter reads goal state from the
synthetic command output and Stop hook feedback in the transcript.

Codex marks a goal `usageLimited` when its account runs out, and an ordinary turn never restarts
it. When a limit ends a turn that was working on a goal, Jones saves that goal's native identity
and revision with the evidence of the limit, in `jones_codex_goal_restarts`. The revision must come
from the Codex process that ran the turn: either before the turn ends, or as that process's first
goal update after it. Only the run that recovery continues from that exact turn, on the account the
move chose or after the reset on the same one, can claim the restart. It sends its prompt once,
checks its saved claim and the owner's Stop, reads the goal, and sets it active only if Codex still
has that goal at that exact revision and has not reported another since. Otherwise the goal stays
as it is, and one the limit still holds gets a "Goal still stopped" notice. If Codex cannot answer,
the restart stays saved: the run asks again every few seconds, and after that the thread's next
turn on that same account does. Codex has no compare-and-set for goals, so a change it has not
reported by the time of the update is not detected. A `blocked` goal also stays as it is: Codex uses that
status both for an outage and for an agent that is stuck, and records no reason that tells them
apart.
A run settles only the restart it holds, so a late reply cannot remove one a newer limit saved. A
restart that cannot be read or saved is tried again while the turn runs, and the same notice says so.

Jones [goal continuity](../../apps/server/src/jones/goals/continuity/GoalContinuity.ts)
stores semantic progress separately from native goal lifecycle. Its durable owner names the exact
environment and provider conversation; a live execution witness authorizes agent writes, while
authenticated owner administration can work without starting a provider. Recovery delivery history
fences continuation even after the current record is detached or retired. A prepared capsule grants
no send authority: dispatch requires a durably committed, single-use permit for the captured producer.
Compaction recovery reads fresh persisted state and injects it as untrusted context. Injection and
bound pause/interrupt remain asynchronous; they do not establish a strict barrier before every
post-compaction token or tool. Native successors need the same continuity check as ordinary starts.

Capabilities must describe what the provider can actually do. Antigravity can capture workspace
checkpoints but cannot roll back its conversation. The [checkpoint boundary](./overview.md#turn-completion-and-checkpoints)
therefore rejects revert before touching files. Native permission and question option IDs must
also survive normalization; a display label is not necessarily a valid reply.

## Attachments and stored history

Attachments live outside the project workspace. The
[attachment boundary](../../apps/server/src/orchestration-v2/AttachmentClaims.ts) validates and claims
uploads for a thread; adapters choose native input formats for those environment-local files.
A path in the prompt does not grant filesystem access. Keep provider sandbox and approval rules
in force; copying uploads into the project to bypass them changes that boundary.

File attachments introduced a replay compatibility limit. Image-only clients cannot decode
file-bearing messages, and an image-only server can fail the entire environment's startup when
replaying one such event. Rollouts and downgrades must account for persisted history as well as
current client support.

## Provider diagnostics

Native event logs retain lifecycle events, responses, and failures. Token deltas and duplicate raw
frames are filtered before adapters copy or redact payloads. The filter accepts both legacy native
events and v2 protocol envelopes; decode failures remain visible through diagnostic frames.

Log payloads have a 64 KiB encoded budget. Large or deeply nested payloads become structural
summaries that retain routing identifiers, methods, status, and error fields. Traversal is bounded
before redaction and serialization, so logging a large response does not require several full
copies. These limits apply to diagnostics; provider event handling is unchanged.

Codex resumes with metadata-only reads when it needs a thread's identity and update time. Its
initialization capabilities opt out of `turn/diff/updated`: T3 derives diffs from checkpoints.
The logger filters those notifications before traversal when an older provider still sends them.

See the [model manifest constraints](./03_providers.md#model-manifest) and the
[shared assistant citation format](../../packages/shared/src/assistantCitations.ts).

## Provider response settlement and checkpoint completion

A run attempt's optional `providerSettlement` distinguishes old history (field absent),
new work without attributed terminal evidence (`null`), and an accepted provider outcome
with its attempt ID, provider turn ID, status and fixed completion time. Adapters forward
existing normalized terminal facts and distinguish provider results, attributed aborts,
and local execution failures. An unknown native reference remains unknown.

Session readiness, finalized assistant text, interrupt intent and checkpoint capture do
not supply provider settlement. A terminal received before its start can recover only
when its normalized snapshot matches the current attempt, provider thread, driver and
run ordinal. An unbound interruption also requires an attributed abort; a local start or
stream failure can fail operational work without claiming a provider result.

Successful provider work can leave the run `waiting` while checkpoint capture finishes.
Response copy, folding and duration use provider settlement; queue, Stop and background
work retain their existing run lifecycle. Checkpoint completion does not extend the
provider response's duration. Rolling back from newer visible work clears only the
restored older response's presentation settlement; its native turn and run history stay
intact. A current-target rollback keeps the marker. Imported V1 messages remain runless.
