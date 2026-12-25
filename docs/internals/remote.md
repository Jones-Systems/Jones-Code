# Remote architecture

Each connection joins a client to one environment over HTTP and WebSocket. The
environment owns providers, execution, files, and durable state. Direct access,
Tailscale, SSH, and T3 Connect change how the client reaches that server; they do
not introduce another execution model. See
[remote access](../user/remote-access.md) for setup.

## Identity is independent of the route

An environment keeps its ID across server restarts and endpoint changes. Saved
connections are local to a client profile; the server's identity and state are
not. A repository identity can correlate clones across environments, but never
routes work between them. A project and its threads belong to one environment;
an agent reaches another environment's threads only through a peer link.
The canonical key follows the `upstream` remote when one exists, so pull request
features target the repository a fork tracks. A fork also reports its own
`origin`, and clients group and label by that, so a fork never collapses into a
checkout of its upstream.

[Environment ID initialization](../../apps/server/src/environment/ServerEnvironment.ts)
must publish a complete ID atomically. Repair of an empty ID file retains a
recovery file so concurrent or delayed initializers choose the same winner.
Removing that recovery state as ordinary temporary-file cleanup can change the
identity underneath an already-running server.

Two Macs serving copies of the same home can both pass the environment ID
check while writing to different databases. The [ownership lock](../../apps/server/src/serverOwnership.ts)
protects one state directory. To move an identity to new hardware, follow
[Replace a persistent macOS host](../operations/persistent-hosts.md#replace-a-persistent-macos-host).

Advertised endpoints are reachability hints. Only the connecting device can
prove that a route works. In particular, a host's loopback address refers to a
different machine when another device opens it. Endpoint selection must not
silently fall back to loopback when a shareable endpoint is unavailable.

A saved environment holds an ordered list of routes, and the
[driver](../../packages/client-runtime/src/connection/driver.ts) connects over
the first that works. Each direct route is first checked with the public
descriptor, so a saved LAN address that a different machine answers on another
network receives no credential. That check is not proof of a working route:
when every route stays silent, each is still tried. A route that fails to
connect, including a blocked one such as a signed-out T3 Connect, moves on to
the next; only an incompatible server stops the walk, because it is the same
server on every route. While connected over a later route the
[supervisor](../../packages/client-runtime/src/connection/supervisor.ts)
preflights the earlier ones and replaces the session when one would connect.
Preflight includes authorization so a route that answers but rejects this
client never costs a working session; a route that still fails afterwards is
held back for a cooldown so a flaky network cannot bounce the connection.

A connected server reports the LAN and tailnet addresses it is bound to, and the
client saves them as learned routes. A learned route reuses the credential of
the route it was learned over: the T3 Connect access token, which is not bound
to an origin because each DPoP proof names the URL it signs, or the paired
bearer token. A paired token only learns a plain HTTP address off the tailnet
when it was itself paired over plain HTTP, so a token paired over HTTPS never
starts travelling unencrypted. Learned routes the server stops reporting are
dropped, which is how a changed LAN address replaces the old one; routes the
user saved are never touched. The reported addresses are hints like any advertised endpoint, so a
learned route still has to answer as this environment before it is used.

A background service with no configured host is what makes this work for
headless machines. It listens on every IPv4 interface and closes each
connection unless both addresses of the direct peer are loopback, private, or
tailnet IPv4. That keeps a VPS's public address closed, including a cloud VM
whose public address is NATed to a private interface. It is not a firewall:
T3 Connect and Tailscale Serve reach the server over loopback by design, and a
proxy that rewrites the source address looks private. One listener per address would
miss a DHCP change, and the wildcard keeps the reported addresses current.

Pull request routing trust covers the whole route list. Adding or changing a route
revokes it; reordering does not, because the same addresses remain trusted.

## Peer links

A [peer link](../../apps/server/src/peer/PeerLinks.ts) lets one environment's
agents work in another. The linking environment signs in to the other's `/mcp`
as an outside MCP client, with a pairing code from it, and keeps that session's
token in its own secret store. The other environment needs nothing new: it
sees one more OAuth client, lists it in Connections, and revokes it there.
Unlinking on the linking side only forgets the token.

- **A tool runs in a linked environment when its parameters take
  `OrchestratorMcpEnvironmentTarget`** as `environmentId`.
  [`McpToolAccess.toLayer`](../../apps/server/src/mcp/McpToolAccess.ts) sends
  such a call there once the tool's access declaration has checked the caller,
  so a read-only or ended caller is refused before anything is sent. The
  thread or project the call names is checked where it lives. A tool that acts
  as the calling thread itself cannot take a linked environment.
- **Every forwarded call carries the calling agent's modes** in
  `T3-Mode-Limit`, which the receiving `/mcp` only ever narrows the client's
  approved access with. A plan-mode agent therefore cannot start full-access
  work through a full-access link.
- **A descriptor's environment id filters addresses; it does not prove
  identity.** The token goes only to an address that reports the linked id, so
  a LAN address that now reports another machine's never receives it. Anything can
  report any id, though, so only addresses from the user's client count as a
  machine's, and never a loopback one, which names whichever machine opens
  it. An address an agent gives is recorded alone, and
  [`linkRequestTarget`](../../packages/client-runtime/src/linkRequest.ts) names
  a machine for it only when the client already reaches exactly one machine
  there. An address alone never moves an unexpired link to another address.
- **The receiving side owns a link's expiry.** It renews the session when the
  link is used and answers each call, stream and read with
  `T3-Link-Expires-At`. The linking side stores that end only when it is later
  and the link has not been replaced since; it never extends a link on its own.
  Every caller that gets such an answer must store it, or a link in daily use
  still ends here, and a history mirror then purges its replica. Receipt lookups
  are the exception: they never change the stored link. A receiving side that
  predates renewal sends no header, so the link keeps its original 30 days on
  both sides.
- **All callers on one side share the link's single session on the other**,
  so idempotency keys are hashed with the caller's namespace before they
  leave. Without that, two agents reusing a key would collide on the far side.
- **A forwarded wait is split into calls of at most 50 s**, because the
  receiving `/mcp` sends nothing while a wait is open and T3 Connect's edge
  drops idle requests after about 100 s.

**Work a link paired below full access starts stays within that link.** The
receiving environment knows a session is a peer link because the linking side
registers its OAuth client with the `t3code-peer-link` software id, and the
marker is signed into the session. Threads that session launches carry it, with
the access it was paired with, as an immutable `linkOrigin`, and so do the
subagents, forks and `create_threads` they derive. The rules live in
[`mcp/linkOrigin.ts`](../../apps/server/src/mcp/linkOrigin.ts) and run in the
shared access declarations, not tool by tool:

- linked work may change only threads with the same origin, not the user's own
  threads and not another link's;
- it cannot change projects, settings or scheduled tasks, nor use the receiving
  environment's own links;
- its project setup scripts are skipped
  ([`ProjectSetupScriptRunner`](../../apps/server/src/project/ProjectSetupScriptRunner.ts)
  checks every path that runs them).

Reads are not fenced, and a client's own `thread.create` can never carry
`linkOrigin`.

**A delegated task can run in a linked environment.** Its child is then an
ordinary thread there, so the parent here records the task without a child
thread of its own (`remoteChild` instead of `childThreadId`). A follower in
[`RemoteDelegation`](../../apps/server/src/peer/RemoteDelegation.ts) waits on
that thread and completes the task with `delegated_task.remote.complete`. That
internal command reuses the parent half of a local finalize, so the parent
wakes the same way. Open remote tasks are followed again at startup, which is
also what keeps restart recovery from treating them as abandoned provider work.

A link unused for 30 days expires, and linking again replaces its generation. The
follower, progress reads and startup recovery read through the environment's
current link, so a renewal does not strand open work. A forgotten link ends the
task with that reason. One result cannot cross a renewal: the receiver ties a
follow-up that restarted a run in place to the link session that sent it, so
that task ends as unconfirmed and names the thread to read.

The source persists a delegation intent before launch, while the receiver owns
admission and dispatch. Recovery retains that intent's original key and task:
an unanswered launch may already have executed. A conflicting admission returns
`request_conflict` without changing its original binding. An unrecognized RPC
error is an uncertain outcome, not evidence that the request was rejected.

Failed recovery attempts have a finite budget of quick attempts per activation.
Once it is spent, the task is parked with one notice to its parent, and attempts
continue about every five minutes, so the task reconnects when its machine
returns. Permanent errors stop automatic attempts; uncertain work keeps its
pending intent and reconciliation guidance instead of becoming a fabricated
failure. Valid owner-approval holds remain actionable and do not consume that
failure budget. Startup, identical-key replay and cancellation can reopen a
quick window without creating a replacement launch. The policy lives in
[`remoteDelegation/Lifecycle`](../../apps/server/src/jones/remoteDelegation/Lifecycle.ts).

An accepted launch whose run is still unknown shows clients that it waits to be
matched, and the slow attempts keep asking for its exact receipt. Time alone
never ends it. Once its parent is settled, it sends no notice, and a result
matched after that point is recorded without waking the parent.

A cancelled reservation never submits its launch again. The sender checks its
task and accepted parent Stop in the writer transaction that records the launch
claim. After a claim, the sender asks a capable receiver to reconcile the
original key. The receiver reads the creation and first-message receipts and
closes each unclaimed launch path in the same writer that admits it. A shell may
remain after its first-message path is closed. A retained accepted first message
returns its original run, so a late binding can still carry the Stop obligation.
An existing launch with missing or contradictory receipts remains unresolved.
An older receiver can withdraw a matching saved admission and still leaves launch
reconciliation pending.

The follower sends Stop only through the original link generation and only to a
receiver that advertises task-scoped Stop. It names the original accepted run
and the Stop generation. The receiver records control for that run, its proved
automatic continuations, and tasks those runs own. A completion wake that
steered into unrelated work does not confer ownership. A manual steering
restart replaces the task's execution, even when it reuses the run ID. A linked
follow-up accepted as an in-place restart can identify its own execution by its
SEND receipt. Both peers need the named SEND settlement capability to report
that result. The receiver selects the reply item for the accepted attempt, and
a later restart cannot supply its answer: the task it replaced ends as
interrupted, without one, when the run ends. Cancelling an unstarted linked
restart preserves the predecessor's provider turn and run-level result waits.
The receiver records the exact stopped runs alongside the command receipt so later result-wait
admission and planned restart recovery honor the scope after event pruning.
The root Stop compares task birth receipts when earlier updates have been
pruned. Missing birth evidence leaves the affected Stop unconfirmed. A queued
wake with both stopped and surviving results waits in place for fan-out to
remove the stopped results before provider admission. Queue promotion and
native start both follow the recorded owner node of each wake member.
The receiver confirms Stop after its scoped controls and captured linked
descendants settle. An unavailable exact provider operation, an uncertain
outcome, or an older peer leaves Stop owed. A foreground Stop requires
provider settlement for the captured attempt and turn. Cursor confirms an
individual shell from a witnessed exit for that shell and its owning attempt.
Public whole-thread
Stop remains available to callers that explicitly request it.
Upgrade the sending environment before relying on this scope. Its older
follower sends the public whole-thread operation without task or run identity.
Upgrading only the receiver preserves that operation's whole-thread behavior.

A held follow-up that arrives after cancellation is withdrawn by its exact
admission ID and binding digest. Receipt lookup can prove a refusal from a
matching admission that ended before dispatch. An unknown outcome keeps the
original reservation open while the link that sent it remains. Removing or
replacing that link takes the receipt with it, so the reservation then ends as
unconfirmed and is not sent again. One that never left is cancelled.

The receiving wait selects a linked result from the original run, its restart
continuations, and wakes tied to those runs by delegated completion records.
Settling the thread there ends a task that still waited on its work, from the
last of those runs that nobody restarted.
The selected run and its settlement checks share a projection snapshot. The
reply names the original run so the sender can verify the selection.
The sender requests named settlement when the receiver advertises
`remoteTaskNamedSettlementVersion`. On an older receiver it waits for the
selected run and its restart chain, so unrelated work cannot hold the result.
Results from nested wakes without that attribution are unavailable.
A saved result remains readable while fresh remote progress is unavailable.

A thread waiting on an answer from a linked thread keeps waiting while the link
is expired and retries at least once a minute. The receiver finds the request by
the environment that sent it, not by link session, so linking again delivers the
answer. An expired and a revoked link refuse with the same code; the stored end
tells them apart, with five minutes allowed for clock differences. A refusal of
a link that has not expired, or a forgotten link, ends the wait as unknown.

The link is routing, not isolation: an agent the link starts runs as the
receiving environment's user. **A full-access link is therefore not fenced**:
its agents can already do anything that user can, so the fence would only stop
T3's own tools. Its work still carries `linkOrigin`, so clients show where it
came from. A stamp without the access, from before it was recorded, is fenced.

## Linked threads across environments

[Linked threads](../user/linked-threads.md) are navigation records independent
of upstream lineage and peer authorization. A cross-environment relationship
can have a local copy in each endpoint's environment, sharing one link ID.
Clients combine copies from connected capable environments; a missing copy
must not hide the copy another environment can provide. This avoids a fleet
store and lets a relationship remain visible when one environment is offline.

Forwarded launches and link mirroring reuse the authenticated
`t3-linked-message-origin` header to identify the originating environment and
thread. Recording cannot make a successful launch fail, and receiving the
header does not grant access or create a reverse peer connection. Subagents,
forks and remote delegation retain their existing lineage rather than acquiring
standalone launch links.

Reverse state describes recording, not message delivery or handoff acceptance:
`local` means both endpoints share an environment; `recorded` confirms the
other copy; `unavailable` means the other copy could not be recorded through
the available capability or authorized route; `unknown` leaves an ambiguous
outcome unresolved. An incoming forwarded launch initially has an unknown
reverse state because its origin records after the launch returns. A one-sided
record remains useful and must be reported as such.

Peer links are directional. A handoff return route naming the origin does not
prove the recipient can reach it: verify the recipient environment's outgoing
link, access, reachability and receiving server support before promising a
native reply. The origin's outgoing catalog proves neither presence nor absence
of that reverse route. Incoming message policy also applies; otherwise the user
can relay the report. Remote-delegation result following uses its existing
origin-side follower and does not prove a reverse messaging route.

These guarantees depend on the running servers' advertised capabilities.
An older peer can still launch a thread without recording the relationship;
an older origin may send no origin header. Source delivery alone does not
upgrade either server or establish installed support.

## Hosted web is a client

The hosted web app stores its connection catalog in the browser and connects
directly to each environment. It does not proxy traffic or hold server-side
pairing state. Hosting the UI over HTTPS therefore cannot make a plain HTTP LAN
backend accessible from that browser context.

A [hosted pairing URL](../../apps/web/src/hostedPairing.ts) identifies the backend
in its query and carries the pairing secret in its fragment. Fragments stay out
of requests to the hosted origin. The browser exchanges the secret with the
environment and strips it from its history. Moving the token into a query
parameter would disclose it to the wrong origin.

## Access and process ownership are different

Tailscale supplies an endpoint for ordinary pairing, so it needs no separate
environment type. Authentication remains the environment's responsibility for
every route. See [environment authentication](./environment-auth.md) and the
[T3 Connect trust boundary](./t3-connect.md).

SSH can launch a server as well as forward a port. Desktop main owns that
transport lifecycle because it can spawn SSH and handle authentication prompts.
The renderer uses the forwarded endpoint through the shared connection runtime.
[SSH cleanup](../../packages/ssh/src/tunnel.ts) releases only the local forward
on disconnect, connection removal, or desktop shutdown. The host server and
provider processes remain running, including a server initially launched over
SSH. Reconnection restores the forward and reuses the host runtime before
opening the application transport.

Older desktop clients retain the previous cleanup behavior and can stop servers
they launched over SSH. Persistence on this path requires compatible updated
clients; a server update alone cannot change an older client's cleanup.

Remote servers can outlive several client releases. Clients must use advertised
capabilities and handle their absence, rather than assume their own version
describes the server. Reconnection must not replace a running host server to
match the client's version. Host service restart, update, and uninstall are
separate operations that can interrupt active work; see the
[update protocol](./server-updates.md) and
[background service](../user/background-service.md).

For persistent Jones hosts, use a host-owned Jones service on a stable loopback
port, reached through the existing direct pairing protocol over Tailscale HTTPS.
The systemd unit `jones-code.service` and macOS LaunchAgent
`com.jones-systems.jones-code.service` are separate from upstream T3 identities.
Adopting an existing upstream service can keep its `t3code.service` unit
(`apps/server/src/jones/hostService/adoption.ts`), so a Jones host may still
run under the upstream unit name.
Local artifact staging verifies Jones repository/source provenance as well as
archive and extracted-entry checksums. The default upstream runtime download is
refused; an explicit network mirror permits checksum-based downloads but does
not establish Jones provenance. Cached reuse requires matching local provenance.
See the [persistent-host rollout guide](../operations/persistent-hosts.md).

The route and server have different lifecycle owners. Host setup records the
ports and disables server-owned Serve; guarded `t3 pair --tailscale` creates or
reuses the persistent tailscaled mapping. A Jones server that finds a pre-existing
exact mapping does not adopt it for shutdown cleanup. Jones writers refuse
conflicting or unknown ownership, except the existing development repoint proven
by a same-environment probe. Guarded removal acts only on the exact recorded
claim. CLI inspection and writes have no compare-and-swap, so a concurrent route
change remains possible and post-write readback detects it after the fact.
Upstream binaries and `dev-share` do not use this guard: reserve a separate
Serve port, distinct from 443 and their configured ports, and inspect drift.
A failed endpoint probe alone never proves a mapping is free to overwrite.

Desktop, web, and mobile still use ordinary pairing, saved connections, and the
existing reconnect supervisor; there is no new client protocol. The Jones desktop's
managed-runtime SSH route attaches to an already-running host service under
`${T3CODE_HOME:-$HOME/.t3}`; it does not download or start a server. The alternate
archive-based SSH route retains `~/.t3` discovery and can download a Node-free
helper from `pingdotgg/t3code` by default before probing the running server. That
route does not provision a Jones service or discover a custom Jones base directory.
For a custom Jones base directory, use direct private pairing or make `T3CODE_HOME`
available to the host's non-interactive SSH shell. Do not start a second foreground
or SSH-launched server against a base directory already served by the host service.

Host availability remains separate from client connectivity. Linux needs linger
for startup at boot and survival after logout. The macOS user LaunchAgent starts
at GUI login; a pre-login boot service needs a separate operational choice.
A laptop disconnect does not stop host-owned providers, but host sleep, logout,
reboot, and service restart can interrupt them. Source support does not prove
that a host has adopted the runtime or that a peer can reach its endpoint.

### Desktop without a local environment

Desktop normally launches its own primary server, but the desktop setting `localEnvironmentEnabled`
(`apps/desktop/src/settings/DesktopAppSettings.ts`) turns that off. Changing it relaunches the app;
no local state is deleted. On the next start the main process skips port selection, server exposure,
and the primary and WSL backends, and opens the window right away. The renderer sees this through
`desktopBridge.getLocalEnvironmentEnabled()`: `readPrimaryEnvironmentTarget` returns null, so primary
auth and platform-managed discovery are skipped and only saved environments (pairing, relay, SSH)
connect. This is possible because the desktop renderer is not served by the backend: the `t3code://`
scheme serves the bundled client from disk (Vite in development) and API traffic always goes to the
environment's own URL.
