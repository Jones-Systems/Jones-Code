# Requests inbox and in-app stacks

[Map index and shared recipes](README.md). The notification checks below cover
the shared renderer with synthetic data. Live receivers and native shells need
separate verification.

Requests opens at `/requests`. The exact designated Laptop receiver
`8750edf7-486b-41ac-81ce-cd50dfeb71eb` stays first, including an explicit unavailable
section if it is not connected. Display names never select another receiver.
The renderer discovers V2 support through the existing authenticated environment
runtime and switches reactively when its adapter is registered. Unsupported receivers retain
V1 review with its explicit 200-record cap, without access or creation features.
Owner authorization and API support are separate. A receiver this session cannot
review for shows one line naming where to review, without views or a warning.

Each receiver has one navigation row for Current, Blocked, In flight, Unresolved,
Access, and Done. Current and Blocked count held admissions. Access shows the active
scope count and also lists pending and revoked grants. Done reports the number of
retained completed requests. Load older records extends the selected view's server
page. A changed snapshot revision requires refresh. Unknown outcomes stay outside Done.
The receiving server excludes peer protocol bookkeeping from queues and counts.
An exact link can still open the retained record.

Select a card to show its details alongside the list when space permits. On narrower
layouts, Back to requests returns from the detail view. The row arrow opens the exact
receiver, request and digest. Access arrows open the exact destination thread. An
exact request link must resolve before the page displays decision controls.
Live thread status and elapsed time
use the existing shell helpers, with no fabricated status when the shell is absent.
Reported source-thread context appears in expanded details only.

Approvals default to 1 day where the server explicitly marks the request grantable.
Choose This request only to omit the grant. Scheduled and unrelated operations stay
once. So does a request that screening found risky or malicious, or could not finish
screening: it needs its own decision even while a timed approval is active, and the
server refuses a duration for it. A bulk approval offers durations only when every
selected request accepts one. When a timed approval has ended, the thread's next message
raises a card again. A standard one says that the approval ended and may be approved for
a new period; a risky one keeps its screening reason. Revoked access stays in **Blocked**
without a card. Duration, Deny and Approve use compact controls; dropdowns show the complete
selected value and placeholder. A duration selection in the access detail pane is
local until Update access or Restore access is pressed. Expiry is receiver-returned.
Revoke sits at the bottom-right. Pending access without a destination offers revoke
only. Restore does not approve a blocked message. Review This Message selects the
same held admission, and Manage Access selects its exact grant.

Each receiver that allows decisions shows up to three of the newest held
requests. For a single approval, select the title or **Request** to review its
exact binding. For multiple approvals, **Requests** opens the receiver's inbox
and each row has its own **Request** link. When more than three are pending,
the footer also opens the inbox. Hover or focus a row while another request
arrives. The new layout waits until both pointer and focus leave.

The heading says what is asked. A message to a thread that is known to be idle reads
**Paused: needs your approval to continue**, with when the thread started and when the
request arrived. If the thread is working, or its state is unknown, the heading is
**Needs your approval**. A new launch reads **Needs your approval to start**. The
screening reason appears above the sender's message, both as plain text. Select the
title or **Request** for the full text. Unfinished screening says so and is never
worded as a finding.

A decision replaces the duration, Deny and Approve controls at once with a short
outcome, such as **Approved: continuing** or **Denied**. The row stays at least as tall
as it was, so the rows below do not move up. It closes after four seconds, even under
the pointer or keyboard focus. Delivery is reported only once the
receiver confirms it. Failed and unknown outcomes stay until dismissed, and a failure
that arrives after the card closed raises it again.

Thread creation results have their own notification per receiver. Subscription
starts at the current feed head. A solo healthy started thread uses a compact
two-line layout with the project icon (project name in its tooltip), truncated
title, short machine route (`Mini → Laptop` with each machine's icon), personal
workstream chip or **Unassigned**, and compact live status; delegated subagents
append the **SUB** tag and a quiet clickable parent-thread line below. It says whether
approval was needed and closes after eight seconds, unless it is hovered or focused.
It does not return after a reload, reconnect or later result. In a mixed notification
only the healthy rows leave. Select an
available thread's title to open it, or the inline arrow to open the exact
request. Failed, unconfirmed, deleted, warning, or multi-result toasts show a
compact header with counts and **Request** / **Requests** link. A width toggle
expands the toast up to the settled-toast width (`expandableFitWidth`) to reveal
long titles without truncation. The arrow before each multi-item row's X opens
that request, and the X dismisses just that result. The corner X dismisses the
notification locally without deciding a request or acknowledging delivery. An
unseen request can raise a new notification.

Requests and creation results never use OS notifications, irrespective of global
notification mode. Other features and global settings retain their behavior.

Verification must exercise independent concurrent decisions, the shared policy
barrier, stale responses, 409 conflicts, lost replies, off-page lookup, changed
cursor revision, 450-record pagination, all durations, once-only eligibility,
restore/revoke generations, and receiver changes. Test pointer AND focus freezes on
arrival, resolution and removal, exact request versus thread navigation, no
historical result replay and 320/900/1440 widths with enlarged text. Use synthetic
isolated state only. Run the [notification browser tests](../../apps/web/src/jones/remoteAdmission/ReviewNotifications.browser.test.tsx)
with `vp test run --root apps/web --config vite.config.ts src/jones/remoteAdmission/ReviewNotifications.browser.test.tsx`.
The tests install a synthetic review client and exercise browser and hash
history. Record candidate-specific captures, widths and gaps with the PR.
