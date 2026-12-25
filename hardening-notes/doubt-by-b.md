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
