CLAUDE_EFFORT: xhigh
(RUNTIME agent, sweep 1; findings are appended as confirmed)

## RT-1 (medium) Workstreams and sidebar profiles stop updating for the rest of the session after one failed stream read

- Claim: both controllers open their server stream exactly once per connection generation; if that stream fails or ends while the WebSocket stays healthy, nothing opens it again until reconnect or reload.
- Where: `packages/client-runtime/src/jones/workstreams/personal/transport.ts:30-41` (one attempt; a clean end is not even reported), `packages/client-runtime/src/jones/workstreams/personal/controller.ts:1675-1685` (sets `subscriptionFailed = true`, never cleared, never retried), `packages/client-runtime/src/jones/sidebarProfiles/transport.ts:16-31` (failure swallowed). Server side the stream is one-failure-fatal per subscriber: `apps/server/src/jones/workstreams/personal/service.ts:1490-1498` and `apps/server/src/jones/sidebarProfiles/service.ts` `changes` run `snapshot()` through `mapEffect`, and any SqlError becomes `storage_unavailable`, which ends the stream.
- Trigger: one `storage_unavailable` (busy/failed read) or stream defect on a live socket. `setEnvironments` skips an environment whose generation/connected/capable/writable are unchanged, so later renders do not help either.
- Consequence: Workstreams: a permanent "Couldn't sync Workstreams ... Check the connection and try again" toast with no retry, fleet edits refused as `unconfirmed`, web live assignments cleared to null, moves made on other devices never appear. A clean end is worse: status stays "ready" while the list is frozen. Sidebar profiles: silently frozen; if it was the first read, every edit answers `offline` although the environment is connected.
- Evidence: uncommitted `packages/client-runtime/src/jones/sidebarProfiles/rt1.repro.test.ts` (4 failing tests, fake timers, 20 minutes, server healthy from the 2nd subscribe): `PROFILES fails subscribes 1 canEdit false {ok:false, reason:'offline'}`, `WORKSTREAMS fails subscribes 1 status "sync_failed"`, `WORKSTREAMS ends subscribes 1 status "ready" confirmed false`. Threads and shells already handle exactly this class with `resubscribeWhileSessionCurrent` (`src/jones/sync/sessionResubscribe.ts`).
- Smallest fix: in both transports, wrap the stream so an end or failure on the still-resolved session resubscribes with backoff (1 s doubling to 30 s, reset after a healthy 30 s) until aborted or `resolveClient` stops returning the client; report `onError` as today and clear `subscriptionFailed` on the next accepted snapshot. The existing test "does not ... clear a subscription error" (controller.test.ts:1257) emits from the _failed_ frame, so either let only a re-opened stream clear it or have the transport signal recovery. Mutations stay single-attempt.
- Files: the two `transport.ts`, `workstreams/personal/controller.ts`, tests in `controller.test.ts` of each. openprs: none on the client-runtime files.

## RT-2 (high for waiting time) Opening the app during an outage's backoff no longer reconnects; the owner waits out up to 5 minutes

- Claim: a Jones change to the connection supervisor makes a foreground wake (`application-active`, `application-active-probe`, `application-active-long`) do nothing while a retry is pending, although backoff grows to 5 minutes and the architecture document says the opposite ("Foregrounding also wakes a pending retry immediately", `docs/internals/connection-runtime.md:33-34`).
- Where: `packages/client-runtime/src/connection/supervisor.ts:1839-1865` (`waitForRetrySignal`: `if (firstLoss) return false; break;`). Upstream (ba148309) returned `resetsRetryBackoff(next.reason)` here, so any wake retried at once. Cap: `RETRY_MAX_DELAY_MS = 300_000` (line 63). Window focus does not help either: `application-focused` is filtered out before the supervisor (`wakeups.ts:41`).
- Trigger: the server (or VPN/tailnet to it) is unreachable for some minutes while the app runs, then comes back without a network-change event on this device; the owner unlocks the phone, wakes the laptop or switches back to the window. Mobile sends only `application-active-probe`/`-long`, desktop system resume sends only `application-active-long`.
- Consequence: the app sits on "reconnecting" with stale threads for the rest of the backoff (2.5-5 minutes once capped) unless the owner finds and presses Retry.
- Evidence: uncommitted `packages/client-runtime/src/jones/connection/rt2.repro.test.ts` (copy of betterRouteRecovery.test.ts plus "RT repro"): 20 min outage, server back, then wake. `resume: attempt 11, retryIn 210 s, connected after 210 s`; `activate: 210 s`; `network-changed: 0 s`.
- Context: deliberate protection against flapping sockets, pinned by "keeps the retry deadline across a failed probe and repeated wakes" (betterRouteRecovery.test.ts:760) with a 4 s delay. The protection is only needed for short delays.
- Smallest fix: `if (firstLoss || delayMs > BACKOFF_RESET_AFTER_MS) return false;` - one immediate attempt per foregrounding when the pending delay is over 30 s, ladder not reset. Tried: both repro waits drop from 210 s to 0 s and all existing tests of the file, including the pinned one, still pass.
- Files: `packages/client-runtime/src/connection/supervisor.ts` (recorded hook), test in `jones/connection/betterRouteRecovery.test.ts`. openprs for connection/supervisor, wakeups, jones/connection: none.

## RT-3 (low): the foreground/keep-alive probe no longer corrects a wrong host clock, so timers stay wrong until reconnect

- **Claim.** The server still answers `server.probe` with `serverTime`, and upstream records it, but the Jones `probe` discards the reply. The host-clock offset is now read once per socket.
- **Where.** `packages/client-runtime/src/rpc/session.ts:1092-1103` (`probe`). Upstream base `ba148309d:packages/client-runtime/src/rpc/session.ts:1092-1109` calls `recordServerClock` with the reply. The call is lost since the sync merge `5a8f21ef8` (the Jones version kept its old-server fallback and span attribute). Server side still sends it: `apps/server/src/ws.ts:3107`. Schema: `packages/contracts/src/rpc.ts:960`.
- **Trigger.** Either clock is corrected while the socket stays open: a VM/WSL/cloud host catches up after host sleep, or a laptop/phone gets an NTP correction after waking. `observeServerTime` repairs only an offset that is too low; one that is too high stays.
- **Consequence.** Every "Working for ..." timer and expiry countdown that goes through `toServerClock` for that computer is wrong by the size of the correction until the next reconnect. Display only; nothing is lost.
- **Evidence.** `/home/user/wt/runtime/packages/client-runtime/src/jones/rpc/rt3.repro.test.ts` ("RT repro: a probe re-reads the host's clock"): connect with a host 10 min ahead, then a probe that answers with the corrected time: `AssertionError: expected 600000 to be +0`.
- **Smallest fix.** In `probe`, take `requestedAtMs` before the call and, when the reply has `serverTime`, call `recordServerClock` exactly as upstream does; keep the `serverGetConfig` fallback (its config also has an optional `serverTime`).
- **Files.** `packages/client-runtime/src/rpc/session.ts`, test in the existing `packages/client-runtime/src/jones/rpc/sessionStreamIsolation.test.ts`.
- **Open PRs.** `openprs rpc/session`: none.

## RT-4 (medium) In Requests, records opened with "Load older records" disappear again within 50 seconds

- Where: `packages/client-runtime/src/jones/remoteAdmission/controller.ts:1082` (`await reconcileFeed(...)` after every poll) → `:578-600` `reconcileFeed` → `:490` `load()` without `older`, which replaces the page with the first 50 records (`:523-534`).
- Trigger: a linked computer has more than 50 records in one Requests tab. Press "Load older records". The result feed is a 50 s long poll (`adapter.ts:229` `timeoutMs: 50000`); when it returns with the same cursor and nothing changed, the controller still reloads the first page.
- Consequence: the list shrinks back to 50 rows while the owner is reading or selecting in it, on every poll, without any change on the server. He can never stay in older history for more than 50 s.
- Evidence: `/home/user/wt/runtime/packages/client-runtime/src/jones/remoteAdmission/rt4.repro.test.ts`, "an idle poll with no change keeps the older records the owner loaded": expected `[a, b, c, d]`, received `[a, b]`.
- Smallest fix: remember that older pages are loaded (set to `older` where `load` publishes the page) and skip `reconcileFeed` when the poll returned the same cursor, older pages are loaded and `loadFailed` is false. A real change still reloads as today. Tried temporarily: that test passes and all 24 tests in `apps/web/src/jones/remoteAdmission/reviewController.test.ts` still pass; reverted.
- Files: `packages/client-runtime/src/jones/remoteAdmission/controller.ts`; test in `apps/web/src/jones/remoteAdmission/reviewController.test.ts`.
- openprs: #1959, #1964, #1971, #1976, #1977, #1982, #2087 (same decide/refusal hunks, lines 597-860) and #2092 (type fields, lines 1-70) edit this controller; none touches `watchResults` or `load`. The fix is a separate hunk, but the test file is edited by most of them.

## RT-5 (low) One failed read ends the linked-computer request feed; pressing Refresh hides the warning but does not restart it

- Where: same file `:1082` (unguarded `reconcileFeed` after a batch; the retry path at `:1040` guards the same call with `.catch`), and `:992-1005` (first `capabilities()`/`head()` outside the retry loop). Any rejection reaches the outer `catch` at `:1084`, and `finally` clears `feed`.
- Trigger: the owner last looked at a Requests tab other than Current (the view is kept after leaving the page), and the separate `page("current")` read fails once; or `head()` fails once when the feed starts. The connection itself stays up.
- Consequence: no approval notices and no launch results from that computer until the window is hidden and shown again, the browser fires `online`, or the environment reconnects (`RemoteAdmissionNotifications.tsx:152-160`, `ReviewClientsCoordinator.tsx:73`). The message says "Refresh Requests"; Refresh clears the message and leaves the feed stopped.
- Evidence: same repro file, "one failed current-page read does not end the feed": `ended: true, changePolls: 1`; after `load()` the state is `error: null, changePolls: 1`. "one failed head read at start does not end the feed": `heads: 1, changePolls: 0`.
- Smallest fix: `.catch(() => undefined)` on the call at `:1082`, as at `:1040` (tried: passes, nothing else fails); optionally give the start-up reads the same backoff.
- Files and openprs: as RT-4. Fix both together or neither.

## RT-6 (low) Publish requests from linked computers have no time limit, so a computer that stops answering freezes the notices and leaves Approve/Deny disabled

- Where: `packages/client-runtime/src/jones/worktreePublish/http.ts:152` (`http.execute(req)` with no deadline). It is the only caller in `client-runtime` without one: the shared helper `state/environmentHttpAuth.ts:356` always has a timeout, and the server's own client for the same API uses `waitMs + 15 s` (`apps/server/src/jones/worktreePublish/WorktreePublishClient.ts:242`).
- Trigger: the network path dies without a reset (sleep, Wi-Fi or tailnet route change) while the 20 s long poll or a decision is in flight. The app itself reconnects, but these two loops are keyed on capability and environment, not on the connection, so nothing restarts them.
- Consequence: no new publish notice from that computer, and `deciding` stays true so Approve and Deny stay disabled, until the operating system gives up on the socket or the page is reloaded.
- Evidence: `/home/user/wt/runtime/packages/client-runtime/src/jones/worktreePublish/rt6.repro.test.ts`: list and decision both "still waiting after 1 hour" on the test clock with a client that never answers. Not measured: how long a real browser keeps such a socket.
- Smallest fix: a timeout around the request in `executeOwnerJson` (`waitMs + 15 s` for reads; for decisions longer than the server's own Git limit), failing with the existing `WorktreePublishHttpError` code `network_error`; the loops already retry after 4-6 s.
- Files: `packages/client-runtime/src/jones/worktreePublish/http.ts` plus a test. openprs for that path: none (server-side publish PRs #1957, #1980, #1986, #2051, #2057 do not touch it).

## RT-7 (low) If a computer's permission check keeps failing for about 22 seconds after connecting, the app stops asking

- Where: `packages/client-runtime/src/state/session.ts:101` and `:236-238`. Jones replaced upstream's retry (`sessionStateRetryDelayMs`, up to once a minute for as long as the connection stays up) with exactly three retries after 2, 5 and 15 s. Upstream's function is still exported at `:55` but nothing calls it, and the comment at `:218-219` still promises a retry "while it stays up".
- Trigger: the first session read after opening the app gets HTTP 5xx or a transport error four times in a row while the WebSocket stays connected.
- Consequence: permissions stay unknown, so controls that need a scope stay hidden or disabled until the window is hidden and shown, the network reports `online`, or the socket reconnects. An environment whose permissions were read successfully earlier keeps the old answer, so only a first read is affected.
- Evidence: `/home/user/wt/runtime/packages/client-runtime/src/state/rt7.repro.test.ts`: the host answers 503 for 60 s and then correctly; 10 minutes later the state is still `Failure` after 4 requests in total.
- Smallest fix: `SESSION_RETRY_DELAYS_MS[consecutiveFailures] ?? sessionStateRetryDelayMs(consecutiveFailures)`; non-transient errors still stop. Tried temporarily: recovers on request 6, and the other 202 tests that use these atoms pass; reverted.
- Files: `packages/client-runtime/src/state/session.ts`, test in `packages/client-runtime/src/state/session.test.ts`. openprs state/session: none. This narrows our difference from upstream.

## Order by value

RT-2, RT-1, RT-4, RT-5, RT-6, RT-7, RT-3.

## Looked at, not a finding

- Update request journal (`jones/updates/actionJournal.ts:60`, 128 KB limit, history capped by count only): it refuses new requests once 64 finished entries exceed the limit. I could only reach that with 63 finished plan installs in a row and no downloads between them; every mixed run passed 200 cycles. Dropped as unrealistic; repro removed.
- Contract capabilities with closed literals under plain `Schema.optionalKey` (`packages/contracts/src/environment.ts`: `workstreamsPersonal`, `settlementRestore`, `queueDispatch`, `linkedThreads` and siblings): a later server that changes one value would make the whole descriptor unreadable to an older client. Nothing on main or in the open contract PRs I compared changes one, and tests pin the strictness for two of them. A rule for future changes, not a bug. No decoder test written.
- Speed: one shell event 0.37 ms at 100 threads, 1.3-1.6 ms at 1,000, 4.3 ms at 3,000. Thread of 2,000 messages: 0.003-0.024 ms per streamed event in the projection, 1.1-1.3 ms per streamed item in the feed, 63-66 ms first view. Nothing worth changing.

## Not covered

`installPlan/{model,presentation,stages,diagnosticReport}`, `updates/executor.ts` beyond the recovery and journal paths, `designRequests/{packetV1,route}`, `voice-review.ts`, `device/stream.ts` (only skimmed), shared `nativeWriterFence` and `jonesActions`, the web hooks that prune answer drafts. Filter, pattern and length changes in contracts were not checked by the version comparison. No repro was run in a real browser or on a phone.

## Owner decisions

None. No security findings.
