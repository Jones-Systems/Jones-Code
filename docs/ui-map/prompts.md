# Prompts

[Map index and shared recipes](README.md). Maintainer journey for reviewing voice
prompts and read-only queue samples in the shared web/desktop renderer. These are
source-derived expectations, not runtime acceptance evidence.

## Entry, scope and shared consumers

Open `/work-queue` directly, `/voice-review`, or **Prompts** in the sidebar
utility menu. Both routes mount
[WorkQueuePage](../../apps/web/src/components/workQueue/WorkQueuePage.tsx), which
waits for client settings and then renders
[UnifiedQueuePage](../../apps/web/src/jones/workQueue/UnifiedQueuePage.tsx) on the
saved default stage unless a link supplies a stage for that visit.

Each environment probes its voice source and queue independently. The page
summarizes them once: a **Sources** button lists each server's prompt review and
work queue as ready, not set up, checking, not responding, could not check, not
available on that server version, disconnected or disabled. Only failed checks on
a connected server are raised on the page, in one alert with **Check again**.
With nothing configured, one empty state says whether sources are being checked,
could not be checked, are offline, or are not set up. A disconnected environment
keeps its last observation and disables actions.

**Review time**, beside Sources on Pending, sets the review countdown for a
source's new voice prompts: off, or 1–30 seconds (30 by default). The countdown
only displays review time. When it ends, or with review time off, a prompt stays
in Pending until someone chooses Send now, and editing, pausing and deleting stay
available. Saves name the revision shown; a change made elsewhere is reported
with the value now in effect, and an unconfirmed answer is never shown as saved.
Servers from before voice review capability version 2, or brokers without the
settings route, show review time as unavailable. Until review time is read (it is
still loading, failed or was refused, or the source predates it), whether a
prompt sends by itself when its countdown ends is unknown: rows show a neutral
countdown such as **2:45 left** that neither promises nor rules out an automatic
release, and point to Send now and Pause.

Pending, Queued and Sent are tabs over one item model,
[buildPromptItems](../../apps/web/src/jones/workQueue/promptItems.ts). Sent uses
[classifySentPrompts](../../apps/web/src/jones/workQueue/classifySentPrompts.ts)
for queue handoffs. Voice text is attached for one exact delivery match on a
queue source bound to the native environment. A direct Dispatcher acceptance
can place a voice prompt in Sent without a queue request. Tab counts appear once a source reports;
`+` marks a capped or partial sample and `?` marks an unread or stale source.
Sent has no count because the sample is not a complete history.

Each stage is a master–detail list
([PromptList](../../apps/web/src/jones/workQueue/PromptList.tsx)). At `md` and
wider the detail is a sticky right column and the first row is selected; below
`md` the detail opens inline under the selected row and takes focus. Rows use
the destination thread's live title and status only when that thread is loaded
for the same environment.

## Synthetic journeys

Use the common isolated recipe with a synthetic voice source and queue sample.
Do not release real prompts.

1. Seed held, paused, blocked (`route_required`) and editing-elsewhere drafts.
   Pending leads each row with the prompt text, then destination, source and
   time; a running countdown reads **24s to review** with a progress line. An
   elapsed or review-time-off prompt reads **Waiting for you**. A blocked draft says
   it needs a destination and offers no way to set one. Edit, then switch rows:
   **Switch prompts?** keeps the unsaved text with its prompt. Change tabs and
   environments; the editor stays mounted, and leaving the page asks **Leave
   Prompts?**.
2. Make an action's outcome uncertain. The row is marked, the badge reads
   **Outcome unknown**, actions are unavailable and **Check current state**
   reconciles without retrying.
3. Seed a released voice prompt, an unlinked queue request and a request with an
   exact native handoff. Queued shows the first two read-only; the proved one is
   one Sent row with its voice text. Its progress list marks the handoff and the
   turn state, and the last line is always **Finished: Not tracked**.
4. Let the sample expire or fail a refresh. The queue header says the sample is
   stale or from an earlier read, and the Queued count gains `?`.
5. Open a queued voice prompt's Workstream section. Corrections are disabled
   while thread labels, recent prompts or the server are unavailable, and an
   unconfirmed correction is never retried. Check that thread membership, voice
   suggestions and queue requests remain distinct even when the names match.
6. Search for text or an ID in the current sample. Filter by attention or click a
   Workstream badge. Change the grouping, then clear filters and open a linked
   prompt by its row link. A missing key reports that the item is outside the
   current sample.
7. Hold focus on a prompt row and refresh the source with a changed sample.
   The focused rows stay in order, and a row that moved becomes unavailable
   until focus leaves.
8. Open **Review time** with no prompts waiting. Turn the countdown off, save,
   capture a prompt: it reads **Waiting for you** with no countdown. Set a value
   elsewhere first: the save reports the change and leaves it in place.
9. Seed a direct Dispatcher acceptance and a delivery with an unknown outcome.
   Open **Delivery receipt** on the accepted prompt to inspect the native
   command, message and sequence. **Open Dispatcher thread** navigates to the
   receipt's destination environment and thread. On the unknown outcome, the
   detail asks the reviewer to check the Dispatcher thread before sending again.

## Evidence

Runtime journeys are `unverified` until a candidate-bound record is added here.
Focused browser tests cover the list, detail evidence, tab counts and the
retained-editor guard; they are render checks, not interaction proof in the app.
