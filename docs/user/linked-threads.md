# Linked threads

Open **Linked** in a thread to find related conversations and continue work
without losing its origin. The section starts collapsed. It brings parents,
delegated tasks, forks, continuations and peers together; forks remain ordinary
forks with their existing merge-back behavior.

Related threads are grouped under **Continuations**, **Parents**,
**Delegated tasks**, **Children**, and **Siblings & peers**. A thread launched
from another appears as a child of its launcher, and threads with the same
launcher can appear as siblings. Delegated tasks keep their task controls and
completed agents remain under **Previous agents**. Navigation links do not
turn ordinary conversations into subagents, transfer task ownership, or change
permissions or visibility.

## Continue or connect work

Ordinary threads launched by an agent gain a navigation link automatically when
the running server supports linked threads. For existing conversations, use
**Link thread…** in the Linked menu and choose **Continued in**, **Continues
from**, or **Peer**. Choose a continuation when one conversation takes work
forward from another; use a peer for related work without a direction.

A continuation stays **offered** until the receiving thread accepts it. In the
receiving thread, choose **Accept** on the continuation, or ask its agent to
accept when it takes on the work. Sending or delivering a handoff does not
itself accept responsibility. The agent's `t3_thread_handoff` tool can send a
handoff to an existing thread or start a new one with that handoff.

Choose **Unlink** on a relationship to remove its navigation link. This does
not delete either conversation, cancel a task, or undo accepted work. Existing
parent, fork and delegated-task relationships keep their own behavior.

## Copy a portable handoff

Choose **Copy handoff text…** in the Linked menu and enter the goal, scope,
status and sources. Paste the result into the conversation that should receive
the work. It includes the origin title, full thread ID, environment name and
ID, and a return route so the receiver can identify the source and report back.
Copying text alone sends nothing and records no continuation; the receiving
thread can accept using the instruction in the handoff.

This is separate from [provider context transfer](./composer.md#switch-providers),
which carries conversation history when changing or restarting providers.
Keep the handoff's origin and return route when relaying it manually.

## Work across environments

Remote entries show their environment. Open them when that environment is
connected; offline entries remain visible but cannot be opened. A one-sided
link means the relationship could not be recorded on the other side. A `+`
beside the count or a footer warning means more links may exist than the
current connected environments can show.

A thread link grants no connection or access. Peer connections are directional:
the receiver must verify its own route back to the origin, its access and the
origin's message policy before sending a native reply. A route from your laptop
to a server does not establish a route from that server back to your laptop;
the reverse route remains unverified until checked from the receiver. If a
reply route is unavailable or unverified, give the report to the user to relay.
See [remote access](./remote-access.md) for connecting to an environment.

Availability depends on the running client and servers. Older servers show
existing lineage without the new linking controls, and a launch through an
older peer may succeed without recording a link. Updating source alone does
not add these capabilities to an already-running server.

## Provider context and recovery

When you [switch providers](./composer.md#switch-providers), restart with saved history or
fork without native resume, Jones Code transfers selected conversation history. This leaves
responsibility for the work in the same thread.

Short conversations fit intact. Longer ones favor the original request, recent turns,
partial work and command outcomes. Comments, annotations, picked elements and terminal
excerpts travel with their messages ahead of older tool activity. Captured diffs, HTML,
styles and output may be shortened. Codex receives historical messages directly when
supported. Other providers receive attributed context. The agent can read older saved
messages on demand. Reattach files and repeat critical constraints.

A handoff must leave room for existing provider context, your request and attachments, instructions,
tools, and subsequent work. If the target conversation has no room for the handoff, Jones Code starts
a fresh provider conversation with a bounded selection of saved history and sends your request
automatically. You do not need to compact manually. If the request and attachments leave too little
room even in a fresh conversation, shorten the request or select a larger-context model. Jones Code
never shortens your request to make it fit.

Recovery leaves running background work intact. Let it finish or stop it before retrying the handoff.

Server operators can set `T3CODE_CONTEXT_HANDOFF_TOKEN_CAP` to change the initial history allowance
(default 16,000, clamped to 1,024–64,000). This is an upper bound, not a provider context-window
guarantee. Text accounting conservatively charges one token per UTF-8 byte, including attribution
and JSON escaping. Imported history has a separate 64,000-byte ceiling. Your current input and
attachment payloads do not consume that ceiling.

Jones Code uses available capacity information for your selected model and options, together with
provider context telemetry. Starting a fresh provider conversation clears prior usage, while keeping
known model capacity. Changing models or context-window options discards stale usage and compaction
thresholds.

When no capacity information is available, Jones Code assumes a 128,000-token window. It reserves at
least 16,000 tokens, or a quarter of the window when larger, for instructions, tools, and subsequent
work. Images reserve an estimated 8,192 tokens each, independent of their file size. Other
attachments reserve 4,096 each for their references. Existing context is estimated from saved
activity when usage telemetry is unavailable. Known smaller windows still constrain the handoff.
These are fallback estimates, not exact token counts. Image resolution, custom models, and hidden
native context can differ, so the provider may still reject an input.

## Goal checkpoints

Jones Code can keep an explicitly initialized goal's intent, finish criteria, progress, blockers
and evidence with its exact provider conversation. Ask the agent to initialize continuity for the
goal and checkpoint meaningful progress. Finishing requires evidence covering every finish item,
with no remaining blocker or unresolved effect. Checkpointing does not start or resume a native goal.

Codex can receive fresh checkpoint context when a turn starts and after compaction. Other providers
can use explicit checkpoint reads when their conversation identity is available. Automatic recovery
is unsupported. A provider switch or fork needs an explicit continuity handoff. If recovery delivery
is uncertain, continuation stays held for reconciliation. An acknowledgement does not resume a paused
goal, and recovery does not guarantee that no model output occurred before context was restored.
The native feature requires no external Goal-Autonomy CLI or project hook. Existing external state
and hooks are left in place.
