xhigh

# Verdicts by B (main 044fed1bf). Scratch: /tmp/claude-0/s/442583327566/scratchpad/b/

## CI-5: STANDS. The trial patch is right as it is.

**Strongest counter-argument 1: pnpm 12.14 (a native build, so its source cannot simply be read here) could use `exports` somewhere.** Tried for real (b/ci5/run.sh, clone of main without `.repos`, `pnpm install --frozen-lockfile --offline`, full wipe between installs, every file of every node_modules compared by path, mode, link target and SHA-1; 374,102 entries):

| Install | Differences to a second untouched install, apart from the files that differ between two untouched installs |
| --- | --- |
| `exports` of all 59 manifests that pnpm does not copy changed (added, removed, a string, `{}`, null, arrays, patterns, a `bin` condition) | 0 |
| Control: one `bin` added to `packages/tailscale` | 3 new `.bin` links |

The files that differ anyway are timestamps (`.modules.yaml`, workspace state), the Node compile cache and four natively built packages.

**Counter-argument 2: the install runs repository code that reads an export.** True, and the only case: root `prepare` runs `scripts/jones/tsrs/patch.ts`, which imports `@t3tools/shared/HostProcess`. A pull request that removes that export breaks `vp install`; today its key changes and set-up fails, with the patch the image mounts and set-up passes. No real loss: the same export is used by the code nearly every suite loads, so they fail; Native Enrollment, Release Smoke and all macOS/Windows jobs still run the install; and breaking `HostProcess.ts` itself already goes unseen by today's key. The files `prepare` writes do not depend on exports.

**Counter-argument 3: `git cat-file` needs file contents, not only the index.** Safe. Every job that asks for the image checks out through the anonymous checkout, which fetches all blobs (sparse only limits the files on disk). The three `--filter=blob:none` fetches are in jobs that do not use the action. A missing or unreadable manifest throws, the key step has `continue-on-error`, and the job installs the normal way.

**Every manifest that must count in full does:**
- root `package.json`: hashed whole from disk (`DISK_INPUTS`), so dropping `exports` from its index entry changes nothing.
- the four `apps/mobile/modules/t3-*` manifests: they lie in the lockfile's `type: directory` entries and keep their blob id. pnpm really copies those.
- a later `injected` or `file:` workspace dependency also becomes `type: directory` in the lockfile, so it is covered by the same rule. There is none today, no `dependenciesMeta`, no `publishConfig`, no `linkDirectory`.
- all other fields stay in the key (`bin`, `scripts`, `files`, `peerDependencies`, `publishConfig` if one is added). `imports` too, which is stricter than needed and fine.

**For the test:** exports only (object, string, removed) gives the same key; a dependency, a `bin`, a name and an export inside a copied `file:` module each give another key.

## RT-1: STANDS. Retry everything except an authorization error. For Workstreams put the retry in the controller, not in the transport.

Reproduced again on main 044fed1bf (4 of 4 fail, one subscribe in 20 minutes). #2105 changes none of these files, and no open pull request touches the client-runtime files.

**What can end the streams.** Both RPCs declare `Failure = <own error> | EnvironmentAuthorizationError`. Traced through `changes` -> `snapshot()` in each service, then through the RPC client:

| Ending | Source | Retry? |
| --- | --- | --- |
| `WorkstreamsPersonalError` / `SidebarProfilesError`, code `storage_unavailable` | any failed SQL or row decode in one `snapshot()` read. The only own code either stream can give: the other 10 Workstreams codes come from writes, `snapshot()` calls none of them | yes |
| `EnvironmentAuthorizationError` | `orchestration:read` is missing or the session was revoked | **no**. House rule in `rpc/client.ts:157`. When the grant changes, `writable`/`connected` change and `setEnvironments` opens a new entry anyway |
| `RpcClientError` | socket lost, protocol defect | yes, while `resolveClient` still returns this client. A replaced session changes the generation, which aborts the old entry |
| defect: `SchemaError` | a snapshot this older client cannot decode; ends only this stream, socket stays up | yes, with backoff. Permanent in the worst case, then one snapshot read per 30 s, as `subscribeDynamicMapped` already accepts |
| other defect | server bug such as a row `normalizeDefinition` throws on | yes, same reasoning |
| interrupt only | server ended the stream's fiber, or the client was closed | yes, unless our own abort caused it |
| clean end | the server's PubSub closed | yes; today it is not even reported |

So the test is "not an `EnvironmentAuthorizationError`", not a list of codes. `Effect.runPromise` rejects with the error object itself, so `error._tag` (or `Schema.is(EnvironmentAuthorizationError)`) is enough.

**Strongest counter-argument: "this adapter makes one attempt" is written down on purpose.** It protects two things, and a retry keeps both: a reply is never credited to another generation (check `resolveClient(connection)` before every attempt) and writes are never replayed (only `subscribe` retries). The connection retry owner is untouched, no socket is opened.

**Second counter-argument: load.** 1 s doubling to 30 s per stream, reset only after 30 s of health (not at the first snapshot: a stream can send one and then fail each time). Worst case is one snapshot read per client per 30 s.

**Where to put it.**
- Workstreams: in the controller. The pinned test "does not ... clear a subscription error" (controller.test.ts:1242) sends a snapshot on the failed frame and wants `sync_failed` to stay. If the controller calls `transport.subscribe` again, the new frame has its own callbacks and only that one clears `subscriptionFailed`. The web and mobile wrappers (`state/workstreamsPersonal.ts`, `personalBinding.ts`) then work unchanged: they reset their own `sequence` and republish live assignments. A retry inside the transport would need a new callback through both wrappers. The transport must also report a clean end (call `onError`).
- Guard the timer with `current(e)` and `disposed`, clear it when the entry is replaced, and call the old `e.stop` first.
- Sidebar profiles: the controller never hears of a failure, so a loop inside `transport.subscribe` (stopped by the abort) is the smallest change. `apps/web/src/jones/sidebarProfiles/state.ts` is in #1915, but does not need a change.
- The status flips to `sync_failed` at the first failure and back about 1 s later, so the permanent toast may flash. Acceptable; it closes itself through `reconcilePersonalConditions`.

**Tests to add:** recovers after a failure, after a clean end, no second subscribe after `EnvironmentAuthorizationError`, none after the entry was replaced or disposed.

## CI-3: STANDS. I could not make the faster code answer differently.

**`imports`, tried to break it.** The new code walks a subtree only if `import`, `export` or `require` stands in its source text, or the whole file if it contains `\u`. Differential test of the real old and new functions (b/ci3/fuzz.mjs):

| Input | Cases | References found | Differences |
| --- | --- | --- | --- |
| Generated sources: every reference form in every position (types, JSX, templates, decorators, class bodies, enums, namespaces, `import =`, `import defer`, attributes, escaped keywords such as `\u0072equire` and `\u{65}`, BOM, shebang, CRLF, U+2028, non-ASCII neighbours like `érequire`), 9 file extensions | 60,000 | 156,275 | 0 |
| Real files with random tokens replaced, removed or inserted (19,683 of them no longer parse: same error text) | 25,000 | 32,550 | 0 |
| All 13,808 tracked source files | 13,808 | 136,565 | 0 |
| Control: the `\u` rule taken out | 1,500 | 4,113 | 45, so the test can fail |

Why it holds: an identifier or keyword can only be spelled differently with `\u`, `\b` only ever finds too much, and child ranges lie inside their parent's. Parent links are used by nothing left in `imports` (`getText(file)` gets the file passed in).

**Ownership.** Exact by construction: an entry ending in `/` is a prefix of a path exactly when it equals the path cut after one of its slashes. `owned` is no longer changed when the set is built. 40,000 random trees and ownership lists (names with spaces, both forms of é, `/`, `a//b/`, entries equal to a file or a directory, overlapping ones) through the real `checkBoundary`: 0 differences in 61,899 violations and 21,546 thrown errors.

**Checks with the patch, then reverted:** `check-boundary.test.ts` 74 of 74 (needs `node_modules/.bin` on PATH: one case spawns `vp`). `--strict --json` byte-identical on current main. 19.6 s before, 13.5 s after.

**Delivery problem, not a fault:** open #1932 changes `check-boundary.ts` (hunks 237, 595, 672, 849, 901) and `check-boundary.test.ts`. Under the current rule that makes CI-3 report-only unless you decide that separate hunks are allowed. The patch's hunks at 627, 640, 703 and 711 lie close to #1932's at 595 and 672.

## RT-6: STANDS WITH CHANGES. Give a time limit to the reads only. A decision must get none.

**What happens when the client gives up on a decision while the server applies it.** Ran the saved server test on main 044fed1bf (real service, real Git push slowed by a hook, handler interrupted mid-push):

> status 2.5 s after the client gave up: executing; remote has the commit: true; deciding again: "Publish request is already executing."; after restart recovery: published

So a client time limit would not leave a decision that can be repeated. `Effect.timeout` aborts the fetch, the socket closes, `NodeHttpServer` interrupts the handler (`HttpRouter` makes routes interruptible unless told otherwise), the Git child goes on and lands the push, and nobody records it. The request shows "executing" until that server restarts (`reconcileInterrupted` runs only at start), and a takeover keeps its `preparing` fence. Today a slow push simply finishes. A limit that fires while the server works turns success into that state.

**No safe number.** A decision waits for a one-at-a-time gate (`executeGate`), then runs up to four network Git steps of at most 60 s each, and the gate's holder may do the same first. Ten minutes would be longer than that, but browsers and operating systems give up on a dead socket on their own time scale anyway, so it buys nothing.

**Is a second decision dangerous?** No. Anything but `pending` is refused (`decideOwnerRequest`, then `claimExecution`), so nothing is published twice.

**Do:**
- `listWorktreePublishRequests`: `(waitMs ?? 0) + 15 s`, as the server's own peer client does. This alone repairs the main fault: both loops (notices, Requests page) retry after 4 to 6 s, and the page then shows the true status of a request whose decision is stuck.
- `getWorktreePublishPolicy`: 15 s. `getWorktreePublishRequest` runs a Git preflight with a 60 s network limit, so not under 90 s; 2 minutes is fine. Aborting any of these three changes nothing on the server.
- `decide`, `updatePolicy`, `reclaimTakeover`: no limit. Reclaim has the same problem as decide.
- Error code `network_error`, status 0. Then the finding's decision half stays open; say so in the pull request.

**Strongest counter-argument: is it worth it at all?** It is low. When the network changes, browsers usually fail the open request themselves; the limit matters for a host that sleeps or a route that silently drops packets. It is small and matches every other caller, so yes.

**New, found here (medium, server, not ours to fix without your word):** the same thing happens today without any client limit. Closing or reloading the Requests page while a publish is being pushed interrupts the handler and leaves the request "executing" until the server restarts. Cause: `apps/server/src/jones/worktreePublish/http.ts`, routes DECIDE, RECLAIM and PEER_RELEASE are registered without `{ uninterruptible: true }` (the option exists, `HttpRouter.ts:616`). One line per route; no open pull request changes `http.ts`, but the test file `WorktreePublish.test.ts` is in #1957 #1980 #1986 #2051 #2057 #2087 #2105. Proved at the service level by the test above; the HTTP step is from reading `NodeHttpServer.ts:383` and `HttpRouter.ts:269`. None of those pull requests makes the decision uninterruptible. If that is fixed, a decision limit becomes safe for new servers, never for old ones.

## SH-1: STANDS WITH CHANGES. The patch is right as it is; only the stated impact is too large.

Evidence in `/tmp/claude-0/s/442583327566/scratchpad/b/sh1/` (fuzz.mjs, fuzz.txt, fuzz2.txt, capacity.txt, before.txt, after.txt). Patch reverted, worktree clean.

1. Can the skip hide a build or change what is shown? Not when a run's list row and its own page agree.
   - The old code rejects the same run on the same question (`descends(installed, head_sha)`), only one request later, into the same counter `noncanonicalOrWrongTarget`. `rejections` has no reader outside the tests; `classifyJonesActionsCheck` does not use it.
   - Differential fuzz, old against patched client, same memory over 3 rounds, main moving, latest and exact target, Linux and Mac: 34,434 checks with agreeing rows (consistent, nothing ready, comparison errors, long lists): 0 differences in the full evidence, state, offer and `listQualifiedBuilds`, and never more requests.
   - Exact target: the target's ancestry is proved before the loop and the list is filtered to it, so the skip never fires.
   - `listQualifiedBuilds`: the budget of 24 is spent before the skip, so the same rows are inspected; fewer requests inside its 15 s.
   - List says success, own page says otherwise (a rerun): 11,262 checks, state and offer never differ. In 943 the shown classification differs, because an older build's rerun no longer counts as failed, cancelled or unknown. That is better: that build could never be offered.
   - A different commit on the page than in the list does change offers (270 of 11,226), always towards offering less. A GitHub run keeps its commit, so this does not occur.
   - Own page cannot be read (404) for an older run: the old code fails the whole check, the patched one does not.
2. Can the earlier ancestry request fail a check that used to pass? Only if two rare things meet on one run: the list says success, its page does not, AND the comparison fails (205 of 11,154 checks in a fuzz that forces both, 6 of them with an offer). Otherwise the old code asks the same question for the same run and fails in the same way. The next check repairs it. No change needed.
3. Is it real on a host? Yes.
   - Service: one `JonesUpdater` per server layer (`apps/server/src/jones/updates/service.ts:1075`), which holds one client from its constructor (`JonesUpdater.ts:313-319`). Desktop: one `#client` per controller (`JonesDesktopUpdatesCore.ts:689`), one controller in the update layer. The memory lives until the process ends.
   - Enrolled followers are not affected (`JonesUpdater.ts:580-587`), as A says.
   - But the state is short. With a newer build ready, the walk stops at it after a few requests. It needs an up-to-date host while main's next build is unfinished. In A's own list of the Linux workflow that is about 7 % of the time (9.6 of 146 hours) for a host that always runs the newest build, so about one to three checks per push. An installed update also restarts the server, so the memory starts empty then: first check 221 -> 113, later ones 112 -> 4.
   - So "1,300 requests an hour" holds only inside that state, not all day, and "checks end as rate-limited" is not shown. Leave both out of the pull request.
4. A's weak point 2 (256 remembered pairs): never worse than today. Mac list with 450 rows, requests per later check, before -> after: 150 commits 455 -> 10, 255 commits 456 -> 10, 300 commits 756 -> 310, 450 commits 905 -> 458.
5. Test: 1 failed / 227 passed without the fix, 228 passed with it (repeated here).

Not checked: real requests to GitHub, and the time of one check on a host.
