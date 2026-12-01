# Native Workstreams members

A member forwards to the one registry home for its owner. The home holds all
metadata, memberships, history and command receipts. The member keeps encrypted
forward records and a bounded memory cache; its thread authority and settlement
remain local. See [native home setup](workstreams-native.md) for keys and lineage.

Member startup and peer-tool mounting require explicit application integration.
The existing startup selector still refuses native-member mode; configuration
alone does not enable forwarding. Do not designate a home, issue keys or enroll a
source as part of a source verification run.

Before enabling a member, verify its singleton registry, owner, principal, home
and generation against the home grant and its source-issued enrollment. Each
incoming peer session must have an authenticated, owner-approved environment and
home-generation binding. A peer label or an environment ID in a request cannot
supply that authority. Missing bindings and grants refuse peer tools. A source
cannot be moved to another registry through the member binding operation.

Thread assignment enters at the thread's owning environment. That environment
admits the original caller and its limits, obtains current source evidence, and
records the request before sending it over its own home link. A linked caller can
use this route only for that source's own thread. Linked metadata requests need
the home route. The home executes supplied-evidence placement atomically without
calling back to the source. Home-to-source verification and settlement use the
home's own link and current source authorization.

If the home is unavailable before dispatch, the request fails without a queued
write. A lost reply after dispatch leaves an encrypted, pinned forward record.
Keep the original operation ID and request. Recovery reads receipts or resubmits
the identical request to the same home and generation. A generation mismatch is
not permission to retarget an open record or start a fresh settlement. Settlement
recovery looks up the original source attempt before considering dispatch.

A disconnected member may show a previously complete list with cache provenance
and stale set to true after checking current local admission. Details,
relationships and history are unavailable. Placement failures must remain
not-ready in the mounted client adapter. Reconnection refreshes observations and
grants no write authority. Open records never expire; terminal records remain for
at least 30 days and while referenced. There is no automatic deletion or retry
timer in these forwarding services.
