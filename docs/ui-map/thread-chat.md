# Thread and chat

[Map index and shared recipes](README.md). Purpose: reach a project's draft or
thread and inspect its conversation without confusing a local draft with a
server-owned thread. Navigation journeys are source-discovered and **unverified**;
the bounded Needs input check has a separate evidence receipt below.

## Source, states and layout

The pathless [`_chat` layout](../../apps/web/src/routes/_chat.tsx) gates access on
authenticated or hosted-static state, otherwise redirects to `/pair`.
[`ThreadRouteView`](../../apps/web/src/components/ThreadRouteView.tsx) renders
[`ChatView`](../../apps/web/src/components/ChatView.tsx) for both
[`/$environmentId/$threadId`](../../apps/web/src/routes/_chat.$environmentId.$threadId.tsx)
and [`/draft/$draftId`](../../apps/web/src/routes/_chat.draft.$draftId.tsx).
The leaf routes render no independent view. Draft promotion keeps the composer
mounted while replacing the URL; testing only the final URL misses this transition.

[`/`](../../apps/web/src/routes/_chat.index.tsx) waits for shell bootstrap, opens
a draft for the most recently updated project, or shows
[NoProjectsHero](../../apps/web/src/components/NoProjectsHero.tsx). A failed
start offers **Try again**. Hosted-static mode without environments instead
shows **Open Connections**. Missing draft state returns to `/`; a missing server
thread redirects only after an authoritative shell snapshot and when other
threads exist. Loading can retain an already known thread shell.

ChatView composes the header, timeline, composer and responsive right panel.
Important states include empty draft, populated timeline, active/queued turn,
request/approval controls, failed send/recovery, attachments, and open/closed
terminal, diff, files, Browser or Device panels. These deeper states are not a
complete feature inventory and need explicit fixtures before runtime claims.

Layout implementation lives in ChatView, ThreadRouteView and their components;
this map creates no replacement design contract. Preserve the draft/server mount
relationship, timeline/composer scroll behavior, mobile composer expansion and
panel sheet versus wide-panel behavior. Test long synthetic titles/messages,
keyboard focus, narrow widths and text enlargement when those areas change.

Checklist journey (full app unverified): open **Thread Details → Checklist** or the
right panel's **+ → Checklist** on a synthetic thread. Add a **Needs you** item with
a bullet note and details. Show that list in chat with `showInChat`. The
[card](../../apps/web/src/jones/threadChecklist/ThreadChecklistChatCard.tsx)
shows the note. Use **Open in side panel** to read the details, filter, and switch
the [panel](../../apps/web/src/jones/threadChecklist/ThreadChecklistPanel.tsx)
to **By section** and **All** for reordering. Add two subtasks with the plus next
to a task. Check one, collapse the count, then filter for **Done** and verify
the subtask names its parent. Return to **All** and expand the count. Move the
parent, check that both children follow, and verify removal names the count
before confirming. Undo the removal and verify the two checkmarks independently. Check the item in chat and verify the
panel and Thread Details progress agree. While editing **Details** under **By status**,
change the item's status from another client. Save the draft and check that the
other client's status survives. Open a second list with the same item ID from
its chat card and verify it has its own details. While editing, have another
client remove the item and reuse its ID. Verify the editor closes and reopening
it shows the replacement's details. If a reconnect loses support for **Needs you**
or **Details**, check that **Add** and **Save** retain affected drafts and stay
disabled until support returns or the unsupported changes are undone. Delete
the synthetic lists when finished.

Known shared consumers:

- Hover a merged Jones Code pull request link in chat to see whether its merge
  commit is in the running version. The `pullRequestVersion` visual scene opens
  the actual Markdown link and captures each result in light and dark. The
  card also serves pull request comment and commit links in web and desktop.
- [ChatComposer](../../apps/web/src/components/chat/ChatComposer.tsx) and
  [MessagesTimeline](../../apps/web/src/components/chat/MessagesTimeline.tsx)
  are composed by ChatView across draft/server and responsive variants.
- [Sidebar](../../apps/web/src/components/Sidebar.tsx) and
  [CommandPalette](../../apps/web/src/components/CommandPalette.tsx) share
  [new-thread handling](../../apps/web/src/hooks/useHandleNewThread.ts).
- Both sidebar status filters consume
  [thread attention](../../packages/shared/src/jones/threadAttention.ts) through
  [the status-filter model](../../apps/web/src/jones/threadStatusFilter/model.ts).
  A proposed plan alone creates no input status; explicit own/child requests and
  native approvals retain precedence. Working includes displayed Waiting rows in
  its count and selection; double-click Hide working excludes both. Triple-click
  opens Recent: one list of unsettled, awake threads by the user's own latest message,
  without groups, pins or reordering; the next click returns to All. Its cards still drag
  out to a composer, chat or Focus Mode gutter. Recent cards name
  their open Workstream after the device through
  [RecentWorkstreamLabel](../../apps/web/src/jones/workstreams/RecentWorkstreamLabel.tsx). Other filtering
  preserves the roster order, including pin order. Counts and positive status
  selections include only unsettled top-level threads, excluding forks, subagents and
  delegated tasks even when their parent is unavailable. The optional activity window
  in Settings → Jones Code limits status counts and positive selections to real
  message/run activity and includes read successful completions with reliable
  completion times. The first number in the pill is the total: every unsettled thread
  in the current sidebar scope at any age, including idle and snoozed ones and forks, without
  delegated work. The activity window never changes it. All preserves the scoped roster; Hide working still removes
  every working row. Current and legacy views expire rows within a minute. Existing user-input cards render the
  instruction, optional choices and open response for `t3_request_user_response`.
- [RightPanelTabs](../../apps/web/src/components/RightPanelTabs.tsx) also serves
  [Pull requests](../../apps/web/src/routes/_chat.pull-requests.tsx), outside
  this map's journeys. Shared workspace header consumers are listed in
  [Settings](settings.md#shared-layout-and-consumers).

### Header telemetry and quick effort selection

The header's fixed panel controls expose their actual element to ChatHeader.
The Jones host-status clearance hook measures overlap and reserves an 8px gap,
including when the monitor/maximize controls appear or the chat column resizes.
Host pills keep their existing progressive compression. Quick effort controls
use a 15% black selection overlay, increasing to 20% on hover.

In a wide draft or thread composer, choose a model offering persistent reasoning.
The [quick controls](../../apps/web/src/jones/composer/ComposerQuickControls.tsx)
show **P** after **E**. Select **P** for Persistent, then **E** to return to
Extra High. Choose **H** and check that the model button shrinks to fit High.
Double-click **E** on a model offering Max and verify Max is selected.
The highlight should follow the selection. Switch to a model without
persistent reasoning and check that **P** disappears. The
[browser test](../../apps/web/src/jones/composer/ComposerQuickControls.browser.test.tsx)
exercises the control and saved selection without sending a turn.

The focused browser regression checks growing controls, narrowing the header,
moving controls outside its column, and restoring the original layout. Local
verification used an isolated component harness with reused dependencies;
full app navigation and packaged native clients remain unverified. No sidebar
behavior, telemetry collection, or provider configuration changed.

### Provider account shortcuts

In a wide draft, use two synthetic accounts from the same provider. Pick a
different model on each account. Hover over the other account's
[shortcut](../../apps/web/src/jones/composer/ProviderInstanceShortcuts.tsx)
and click it. If both accounts offer the current model, the tooltip and
selection should show that model. Repeat from the same starting draft with
the current model missing on the target account. Expect its remembered model,
then its picker default if neither model is available.
The [browser test](../../apps/web/src/components/chat/FavoriteModelShortcuts.browser.test.tsx)
checks the label and click without sending a turn.

### Thread controls in Focus Mode gutters

Open a thread from its pop-out menu or the command palette, or drag a thread,
Workstream or sidebar profile circle into a gutter. In a live pane, click the title to reveal the
thread in the sidebar, double-click to rename it, or use the chevron for
thread actions. The project button starts a thread in that project. Details,
the terminal drawer and the right panel belong to the displayed thread.
Open in main and Close pop-out remain at the end of the bar.

Toggle Details in the header or use the thread details shortcut in that pane.
The card takes space beside the conversation. In a narrow pane it scrolls
above the conversation. Editing, clicking elsewhere and resizing keep it open.
Toggle it again to reclaim the space. Each slot remembers the open thread for
the current session. The main thread keeps its own setting.

[Workspace browser coverage](../../apps/web/src/jones/popoutThreads/PopoutWorkspace.browser.test.tsx)
uses synthetic threads and checks both gutters. It does not exercise native
window dragging or a packaged desktop client.

### Expected thread responses

When a goal and background work coexist, the background-work banner and its
Stop action precede the goal in the thread status at the end of the timeline;
both stay visible there. Child questions and urgent notices retain their
priority. The earlier browser verification used the composer stack layout,
where an isolated synthetic result wait beside an active goal kept Stop
visible and keyboard expansion reached the goal's Clear control, and Settle
persisted across reload. The end-of-timeline layout is unverified in a browser. Server
integration tests cover Stop, held queues, subsequent Settle and legitimate
queued-message/approval blockers. Native mobile and packaged desktop remain
unverified; the projection fixture does not prove live provider termination.

An explicit expected-result request keeps its sender **Waiting** after the
foreground turn ends. The pending-work banner identifies the expected response.
An ordinary message or navigation link alone does not establish a wait. A
correlated answer or explicit release clears that dependency; unrelated replies
and the recipient finishing a turn do not. Multiple requests clear independently.
Active foreground work, owner input and approval controls retain their existing
status precedence.

For isolated verification, send an expected-result request between two synthetic
threads, finish the sender's turn, and check its sidebar status and chat banner.
Reconnect without a new conversation event and verify that Waiting persists.
Deliver an unrelated reply, then the correlated result, and check that only the
result clears the wait and wakes the sender. Repeat with two requests, a release,
and an ordinary no-response message. Inspect the existing mobile thread list and
pending-work sheet as well as the shared desktop renderer. These journeys require
feature-revision evidence before being reported as verified.

### Jarvis controls in the running-agents pill

Hover or focus the [running-agents pill](../../apps/web/src/jones/runningAgents/RunningAgentsPill.tsx)
in the sidebar header to see machine counts and Jarvis status. Move into the
card to dismiss a delivery alert, then verify a different capture can show a
new alert. Right-click the pill or press Shift+F10 for desktop Jarvis controls.
Exercise ready, muted, recording, off, and offline with a synthetic bridge.

**Missed Me** comes first in that menu when the connected Jarvis reports
`missed_report_available`. It is disabled while that is false and absent on
older versions. One click sends one `report_missed` request and never retries;
a toast shows the outcome. The heard phrases are private speech: they appear
only in that toast and must not be logged, stored or sent elsewhere.

A Dispatcher-stage alert, such as an unknown dispatch outcome, shows
**Open Dispatcher** beside **Dismiss** when Jarvis recorded the Dispatcher
thread that received the original delivery. It opens that thread in the main
window through the sidebar's thread navigation and leaves the alert in place;
it never dismisses, retries or resends the delivery. A dispatched alert with no
recorded thread, or one on an environment this app does not know, keeps the
button disabled with an inline reason instead of opening the current
Dispatcher. Local capture alerts such as a missing wake word offer **Dismiss**
only. A saved but disconnected environment opens the thread view's own
unavailable state.
The Appearance previews share the pill and show its configured icons and styles.

### Sidebar build label

The environment-filter footer in current and legacy sidebars, and the Settings
sidebar, shares `SidebarEnvironmentFilters`. Keep its environment buttons at
their normal size. The build label uses the remaining width with a 2px minimum
gap, shrinks from its normal type size to 6px, then shortens timed labels to the
last four digits. Widening restores the full label. Focus/hover retains the exact
build identity; source/version fallbacks are not shortened to a fabricated time.

The browser sizing regression beside the component covers the 6px boundary,
shortening, expansion, containment and filter interaction. The existing browser
test covers the source fallback. On October 25, 2026, isolated development
readback at 1280 CSS pixels and device scale 2 exercised the current sidebar
from 256–420px and back: the full label reached 6.05px at a 268.3px sidebar,
then used four digits below that boundary with at least a 2px button gap.
The fixture used a synthetic build timestamp and an empty task-owned project;
it did not run a provider. Candidate: base `139eee2f067297f93813e1218b253f08705e9be1`,
component SHA-256 `a743ea20a26e73bb08644156fa86f4140592d0b4ac82596d98042f9ccac4ba5f`.
PR attachments show the actual component before/after at 280px in Chromium.
Integrated Browser snapshots timed out; geometry and filter readback succeeded.
Settings, legacy navigation and packaged native shells were not exercised.

### Linked thread details

[ThreadDetailsPanel](../../apps/web/src/components/chat/ThreadDetailsPanel.tsx)
mounts [ThreadRelationshipsControl](../../apps/web/src/components/chat/ThreadRelationshipsControl.tsx).
Its [Linked section](../../apps/web/src/jones/linkedThreads/LinkedThreadsSection.tsx)
starts collapsed and resets closed when the selected thread changes. The header
shows distinct related threads, a plus sign for incomplete results and a Continued
shortcut when a successor exists. It counts pending, starting and queued tasks
as pending, separately from running agents, even before a child thread appears.
For retries, the latest task owns the child row after reconnect. Expanding it
exposes Continuations, Parents, Delegated tasks, Side chats, Children, and Siblings & peers.
The groups retain fork ancestry, context transfers, previous agents and their
existing task controls. A related thread appears once, with additional
relationships shown as secondary labels.

[useLinkedThreads](../../apps/web/src/jones/linkedThreads/useLinkedThreads.ts)
combines navigation links from connected capable environments with existing
lineage. Task and continuation rows omit “on …” for the desktop client’s
primary and desktop-managed local backends; other destinations retain their
machine label even when the subject thread is on that same remote server.
Browser clients retain explicit locations. Rows retain destination-aware
navigation; offline destinations are disabled and incomplete coverage remains
visible. Old servers retain the lineage view. Links grant no task control or
connection access. The section menu offers Link thread and Copy handoff text;
continuation recipients can accept an offered handoff from the row menu.

Hover or focus a delegated task on another machine to see its model, recorded
effort, and the available way to open the thread. When the destination is
unavailable, saved model and effort details can still appear.

For the source-discovered journey, open details on synthetic threads with a
continuation, launch parent, sibling, fork and delegated task. Expand Linked,
open its groups, navigate related threads, and use an existing task control.
Create a manual link, accept a received handoff, copy its full origin/return
address, unlink it and reload to verify persistence. Switch threads and confirm
Linked starts closed again. Test unavailable environments and the lineage-only
compatibility view separately.

The [Linked browser regression](../../apps/web/src/jones/linkedThreads/LinkedThreads.browser.test.tsx)
and [lineage browser regression](../../apps/web/src/jones/remoteAgentLineage/ThreadRelationships.browser.test.tsx)
cover component interactions; integrated runtime captures and backend readback
are separate evidence. This map does not claim the journey has been exercised.

### Start Side Chat

In a started web or desktop thread, [Start Side Chat](../../apps/web/src/jones/linkedThreads/StartSideChat.tsx)
follows project scripts in the workspace section. Check a blank draft, a busy
thread with an unsent draft, a worktree being prepared and an older server
without `sideChatDigest`. The action appears only on started main threads
and explains when the workspace or server is unavailable.

Open a tab, let the parent make progress, then ask for a diagram. Verify the
parent keeps its draft and active turn. The first question uses recent excerpts
at send time. Close the tab, reload and open **Linked → Side chats** to see the
same diagram again. Check that the sidebar stays unchanged. Closing an unused
tab should remove just that conversation.

For a provider with Jones Code tools, check the parent's `t3_thread_links`
result for the direct child. Read its activity with `t3_thread_read`, then
read the local completed render by `itemId` in the activity view. The parent can
page through `savedHtml` for a stored page up to 2 MiB. Other threads and
inherited items should return ordinary tool history only.

### Consume a Superwhisper recording

On macOS desktop, open a draft or existing thread. The
[waveform button](../../apps/web/src/jones/superwhisper/ComposerSuperwhisperButton.tsx)
sits between the voice input microphone and the separate round Send button.
The mic and waveform use the same idle styling, and Send uses the theme color. In the
[synthetic bridge fixture](../../apps/web/src/jones/superwhisper/ComposerSuperwhisper.browser.test.tsx),
click **Consume Superwhisper recording** with setup pending. Expect a red
**Starting…** button, then **Waiting…** when the desktop announces the capture.
Click again during either state or while recording. Cancellation should restore
the waveform without sending, even after a delayed setup reply. At
**Post-processing…** a click stops the transcript from being sent, and a notice
says that the recording is still in Superwhisper.
Retry and allow the fixture to deliver once. **Sending…** blocks a second action.
A recording over 4½ minutes stays at **Post-processing…** while Jarvis may still
transcribe it again; the second transcript is sent, or the first if none comes.
If a second one was expected, a warning then says that only the first was used.
A recording has no length limit. If it is cancelled in Superwhisper, or paused for
over two minutes, the capture ends with a notice and the next recording goes to the
next waiting thread, which is told how to move the recording over. If a recording
fails, its thread waits 30 seconds for another and a notice says so.
A capture started during a recording takes that one, even while
an earlier recording is still being transcribed.
It also takes one whose transcript was finished at most two seconds before the
click, but nothing older.
After a cancelled or expired capture, starting another one takes the same recording
again until it has words.
An empty retained draft should remain in the sidebar after cancellation.
When a draft already has text, the arriving transcript inserts at the chat's last
[recorded composer cursor or selection](../../apps/web/src/jones/superwhisper/composerCursor.ts)
(remembered even after leaving and returning to the thread) and sends the full merged
message, falling back to appending after a blank line when no cursor was recorded.

If Jones Code closes before a transcript arrives, the next start shows a notice
that links to the thread and stays until it is dismissed. It also says when the
text was left in the draft or may not have been sent. The
[capture records](../../apps/web/src/jones/superwhisper/captureRecords.ts) behind it hold
no transcript text, and they stop a window reload from adding a transcript twice.
A reload during a send repeats only the transcript and leaves newer text in the draft.
If you had sent or deleted the transcript yourself, nothing is sent and a notice says so.
A transcript for an archived thread, or for a question in it, stays in that thread's
draft. One for a deleted thread stays in Superwhisper only. A notice says so in both cases.

The fixture resets its own draft and bridge. Packaged macOS capture and real
recordings remain unverified.

While Superwhisper is recording or transcribing, plain Enter with no written
instructions attaches the recording, including when the draft has items. One
[rule](../../apps/web/src/jones/superwhisper/SuperwhisperEnterShortcut.tsx) decides where it goes:

- From the message box, to the thread, even with a question open.
- From an inline question's empty answer box or the thread page, to the open
  question. If it takes no written answer, to the thread.
- From the notification dock's empty answer box or a mouse-focused option, to
  that card's open question. This also works in Settings and the popped-out
  window. If the popup cannot attach the recording, the notice appears on its card.
- In another thread, that thread lines up behind the one already waiting or recording
  and gets the next recording.

It works at every window width and through popovers opened by hovering. A narrow,
collapsed composer shows the capture once it has started. A thread takes one capture at a time.
When the desktop identifies a recording, Enter's capture is limited to that recording.

In the message box, a draft with only items takes **Enter** once to attach the running recording
or wait for the next one. This applies to thread and Workstream chips, linked pull requests and
issues, images, files, mentions, and other attached context. The transcript and draft items go
out together. Press **Enter** twice within 600 ms in the same unchanged draft to send the items
alone. The second press cancels a capture started by the first. A capture already in progress
continues. Holding Enter counts as one press. Typed words, slash commands, and skill invocations
send with the first press, and the send button and Mod+Enter work as usual.

If Enter cannot attach a running recording, it does nothing else and one
[notice](../../apps/web/src/jones/superwhisper/superwhisperEnterCue.ts) says why:
an approval is pending, the thread already has a recording, focus is on a button
that no key moved it to, a menu or dialog is open, the question is minimized, or
the message box contains text or is already sending. In a mode with AI formatting,
the desktop reports that the recording has stopped once its raw words are there.
For the few seconds until the formatted text, Enter on a clicked button attaches
the recording, or presses the button if another capture has it. If the check fails or takes over a second, the
notice says so and nothing is resumed or sent. An empty box keeps its usual action when nothing
is recording, including **Resume thread**. Dictation and controls that Tab or an arrow key moved
focus to keep Enter throughout. While a thread's recording is recorded or transcribed, which the
desktop reports as one state, another Enter there shows the notice too. A Mac
without a Superwhisper recordings folder skips all of this.

After you pick an answer with the mouse, focus stays on an option. While a
recording runs, Enter there records for the open question instead of picking.
Otherwise every key works on the options as usual.

Only a key that [moves focus](../../apps/web/src/jones/superwhisper/keyboardFocus.ts)
makes a button the keyboard's. Copy, Escape, Page Down or a letter after a click
does not, nor does the app moving focus itself. The same holds for the notification
dock in each window.
The full-app tests cover [what Enter attaches](../../apps/web/src/jones/superwhisper/enterAttach.cases.tsx)
and [when it cannot](../../apps/web/src/jones/superwhisper/enterCue.cases.tsx).

#### Answer questions with one recording

The same waveform sits beside the paperclip in each
[question's answer box](../../apps/web/src/jones/questionAnswer/QuestionAnswerFooter.tsx)
when the desktop reports `questionTargets`. In the
[question fixture](../../apps/web/src/jones/superwhisper/ComposerSuperwhisper.browser.test.tsx),
press it on question 1, move to question 2 and press it there. One capture stays
active, both progress marks turn into waveforms, and the line under the box names
the covered questions and those still missing. Neither a choice, Enter nor Send
submits meanwhile. When the recording arrives, each question gets the words spoken
after its press. The request sends once if every question then has an answer;
otherwise the card opens the first missing one. Press the active question again
to take it back out. If the request ended meanwhile, the text is in the thread's
draft. Splitting a real recording remains unverified.

### Queued-message batch steering

The active thread composer exposes
[QueuedRunsControl](../../apps/web/src/components/chat/QueuedRunsControl.tsx).
Its header uses the [batch action](../../apps/web/src/jones/queue/QueuedSteerBatchAction.tsx)
and the [shared selector](../../packages/client-runtime/src/jones/queue/queuedSteerBatch.ts);
native mobile consumes the same selector through its own queue sheet.
The layout regression in the Jones browser test exercises long queued content,
control alignment and containment at 800px and 320px browser widths. Full-app
Browser-panel navigation and packaged clients require separate runtime evidence.

For the account-change journey, start a synthetic active Codex turn and queue
four ordinary messages whose saved account, provider thread and model differ
from that turn. With no pending request or edit, **Steer all (4)** must be
enabled. Click once: one command must contain all four ordered message IDs.
Server readback must retain the four original messages and create one combined
provider input. For a speed change, save Ultrafast while a Standard Codex goal
is active on the same account. **Steer all** should send into the active turn.
An inherited peer follow-up can also join that run at the next safe tool
boundary. A queued explicit speed change waits for its own turn, and
Ultrafast stays saved for a subsequent turn. Pending requests,
stale message versions, maintenance commands, ended turns and input limits
retain their own guards.

The adjacent [browser regression](../../apps/web/src/jones/queue/QueuedSteerBatch.browser.test.tsx),
[client tests](../../packages/client-runtime/src/jones/queue/queuedSteerBatch.test.ts)
and [server integration](../../apps/server/src/jones/orchestration/QueuedSteerBatch.integration.test.ts)
cover those layers separately. Use the Browser-panel workflow for interactive
candidate evidence and retain its exact fixture, source and captures with the
PR. Synthetic component evidence does not qualify a live provider, packaged
desktop shell or native mobile interaction. Reset only the task-owned fixture;
do not consume or remove messages in another thread to reproduce this case.

### Destination shell blocks

The accepted code-block toolbar also hosts the destination chip and Play control
for `jones-shell` fences. [ChatMarkdown](../../apps/web/src/components/ChatMarkdown.tsx)
dispatches these to the [Jones controller and view](../../apps/web/src/jones/shellDestination/ShellDestinationCodeBlock.tsx).
Ordinary shell fences retain their existing source-thread terminal callback;
`environment=` on an ordinary shell fence suppresses Play and explains the
dedicated grammar. Other Markdown consumers without a thread, shell callback or stable
message identity show the destination but cannot run. Each assistant message and
block keeps its own terminal association. Legacy associations without message
identity show an ambiguity warning and disable ordinary Play; Run again explicitly
starts a new terminal without attaching or changing the old association. Native mobile has no new Play control.

The chip uses the clicking client's exact-ID connection catalog. Its label is
authoritative; an unknown or mismatched agent label is shown as a claim and cannot
select a computer. The toolbar retains its existing insets and actions. Status
and long labels wrap within the block; the inline terminal has a 256px frame
and a wrapping header with destination, destination cwd, status, Close and Run
again. Updated destination servers start these shells in their dedicated
`destination-shell` directory and the header displays the reported working
directory when the server publishes the session. Check narrow widths, keyboard
focus and enlarged text alongside an ordinary shell block and Mermaid block,
which share the toolbar/frame.
The inline terminal's bottom-right **Copy terminal contents** button uses the
message-copy confirmation. Run a synthetic command, click Copy, then paste into
an isolated text field: expect the current plain text including retained
scrollback, with soft-wrapped lines rejoined and the selection unchanged. Append
more output and copy again to check freshness. The ordinary drawer does not
enable this footer. The Jones terminal-contents unit and browser fixtures cover
formatting and the real surface/button interaction; they do not qualify a live
remote connection or the native desktop shell.
Command terminals close on the owning server after thirty minutes of observed idle
shell time, confirmed by prompt/preexec hooks in Bash 4.4+ or Zsh. Shell
builtins running without children remain protected. Unsupported shells, old
sessions without hooks, or startup configuration overriding the hooks stay open.
Input, output and detected commands reset the interval. Running
subprocesses, shell helpers, a replaced root command or uncertain inspection keep
the terminal open; disconnecting the client does not disable cleanup. Expiry
retains history on the server but removes the live session. The inline card then
shows unavailable; explicit Run again allocates a fresh terminal. Revisiting a
source drawer command attaches without launch fields and cannot recreate its
expired shell. Ordinary manually opened terminals retain their existing lifetime.
New sessions on updated servers recognize the reserved remote IDs; existing
shell processes without the new prompt hooks remain open. The fresh source-drawer
identity requires an updated web/desktop client. Source delivery does not update
installed clients or servers.

The composer [code-block node](../../apps/web/src/components/chat/ComposerCodeBlockNodeView.tsx)
also uses the frame. [File previews](../../apps/web/src/components/files/FileMarkdownPreview.tsx),
[pull-request Markdown](../../apps/web/src/components/pullRequest/PullRequestMarkdown.tsx),
plans, item inspection and pending user-input panels consume ChatMarkdown without
the project shell callback; their new destination blocks must remain disabled.
These secondary consumer journeys remain runtime-unverified.

Runtime evidence: primary verification on the repaired source in
`e84312a33afe1d9ae932b26ad820bceb445bdd95` used two isolated server environments
on one VPS. Play opened the destination-local PTY and cwd, accepted interactive
input, reattached after reload without replay, and explicitly closed. An unknown
destination stayed disabled. Screenshot and recording are published in
[PR #521](https://github.com/Jones-Systems/Jones-Code/pull/521).
This establishes the shared-renderer native terminal path; it does not establish
physical multi-host behavior or packaged macOS behavior. Navigation, process
restart, source-self behavior and the other disabled-state variations below have
focused harness coverage where applicable and remain runtime-unverified.

Runtime qualification recipe:

1. Start two isolated synthetic environments using the common development recipe;
   connect the same browser client to both and retain their exact IDs and labels.
   Give each a distinct disposable server cwd. Use a project-backed thread on A.
2. Supply a completed assistant fixture with a `jones-shell` fence whose metadata
   is `environment=<B's exact ID> label="<B's label>"`, and whose single command
   prints `pwd` plus a unique marker. Use the existing supported fixture/message
   path; no private conversation or credential copy is part of this recipe.
3. Click Play twice quickly. Observe one B-local terminal and one marker, B's
   server cwd, and no terminal opened on A. Type into the inline terminal to check
   interactivity. Navigate away/back and reload; output remains without replay.
4. Explicitly Close; verify the session and history are removed. Run again should
   allocate a different terminal ID. Let a separate run exit and check its output
   remains readable. Stop/restart only the owned B fixture and reattach: show the
   missing/restarted state, with no automatic command or replacement shell.
5. Repeat with A as the destination: the existing thread drawer/cwd behavior must
   remain. Test unknown ID, an ID prefix, mismatched label, disconnected B and a
   terminal-permission-limited synthetic connection; each must visibly disable
   execution. Also check incomplete/streaming and multiline blocks.

Pure resolver/controller tests and the focused browser harness exercise the
real Markdown toolbar with synthetic connection/terminal adapters. They do not
prove native PTY behavior, transport reconnect, desktop packaging or another
client's catalog. The primary agent owns actual two-environment execution,
captures, candidate/build/viewport evidence and fixture cleanup. Explicit Close
is the per-run cleanup; navigation and component unmount intentionally leave
sessions alive. The all-terminals view can expose these destination-local
synthetic-thread sessions.

## Entry points and journeys

Every row uses the [common launch/pair/capture/reset procedure](README.md#common-environment-and-recipes).
Use only IDs and workspaces produced by the isolated fixture. Each row is a
separate entry path; a success on one does not verify another. Capture the route,
visible selected thread and composer/timeline state after each action. For
navigation-only journeys, return to the starting fixture route to reset; close
only overlays opened by the journey. Preserve state for inspection.

| Entry and initial fixture                                     | Ordered actions                                                                                                                                                                                                                                                                                                                                 | Observable expectation and additional reset/limits                                                                                                                                               |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/`, empty connected environment                              | Navigate to `/`; wait for bootstrap; choose **Add project**, select a disposable workspace through the palette, then open its new thread. Separately choose **Start without a project** when available.                                                                                                                                         | Empty hero gives way to a draft; project and scratch paths are separate checks. Keep the created synthetic project/draft in the owned home; do not delete shared projects to reset.              |
| `/`, existing synthetic project                               | Navigate to `/`; observe automatic draft opening. If the source's failure state is safely reproduced, click **Try again**.                                                                                                                                                                                                                      | Draft belongs to the chosen recent project. Failure/retry needs a controlled fixture; do not break a real environment to force it.                                                               |
| Direct server route                                           | Create a synthetic thread through supported app commands, then navigate to its `/<environmentId>/<threadId>` URL and reload.                                                                                                                                                                                                                    | Correct scoped thread and timeline; no cross-environment ID substitution. Missing/loading cases require separate fixtures and bootstrap observation.                                             |
| Direct draft route                                            | Open a draft normally, retain its generated URL, navigate away and back.                                                                                                                                                                                                                                                                        | Same draft prompt/attachments when retained. An arbitrary invented draft ID is not a fixture; absent drafts return to `/`.                                                                       |
| Sidebar and legacy sidebar                                    | Click the synthetic thread or draft row; separately use the project/new-thread action in each enabled sidebar variant.                                                                                                                                                                                                                          | Selected row and route agree. Use actual snapshot names, not hard-coded coordinates.                                                                                                             |
| Palette and shortcuts                                         | Open the command palette, select a thread or new-thread action. Separately exercise `chat.new`, `chat.newLocal`, and `chat.newWithoutProject` using the current configured bindings.                                                                                                                                                            | Draft target follows context; multiple project groups may open the project chooser. Binding definitions and user overrides, not guessed key chords, control the shortcut.                        |
| Prompt link [`/new`](../../apps/web/src/routes/_chat.new.tsx) | Use a synthetic link accepted by [NewThreadLinkView](../../apps/web/src/components/promptLinks/NewThreadLinkView.tsx); inspect its project/provider prerequisites before any start.                                                                                                                                                             | Link preparation and resulting thread are distinct states. Starting can execute a provider/workspace action; blocked without that separately scoped fixture.                                     |
| Thread references and citations                               | Click a fixture's [Markdown thread link](../../apps/web/src/components/chat/MarkdownThreadLink.tsx), [context chip](../../apps/web/src/components/ThreadContextChip.tsx), or [assistant citation](../../apps/web/src/components/chat/AssistantCitationChip.tsx); test each separately.                                                          | Correct target thread, with citation navigation handled by [assistantCitationNavigation](../../apps/web/src/lib/assistantCitationNavigation.ts). Missing target/environment is a separate state. |
| Relationships and timeline links                              | Open [ThreadRelationshipsControl](../../apps/web/src/components/chat/ThreadRelationshipsControl.tsx), then select a synthetic related thread; separately follow a timeline thread link.                                                                                                                                                         | Target route and selected thread agree. Relationship creation/merge is not authorized by this navigation recipe.                                                                                 |
| Notifications                                                 | With an authorized synthetic notification fixture, choose **Open thread** in [ThreadNotificationCoordinator](../../apps/web/src/components/ThreadNotificationCoordinator.tsx); separately click its native notification or a [settlement notification](../../apps/web/src/jones/settlementNotifications/SettlementNotificationCoordinator.tsx). | Correct thread opens. Native notification permission/host behavior and settlement fixtures are unverified; no live notifications are reused.                                                     |
| Reopen/restore                                                | Close a fixture view through the app, then invoke the configured [reopen shortcut](../../apps/web/src/components/ReopenClosedViewShortcut.tsx); separately exercise thread-action restore in [useThreadActions](../../apps/web/src/hooks/useThreadActions.ts).                                                                                  | Restored draft/server route matches its retained target; reset by returning to the initial view. Archive/delete/restore effects need task-owned fixture state.                                   |
| Composer promotion and recovery                               | With separately authorized provider execution, submit a synthetic draft; observe route promotion and retained composer. Exercise background/fan-out navigation and **Restore prompt** only with their controlled success/failure fixtures.                                                                                                      | No lost newer draft and correct server target. These ChatView paths are discovered, not provider-tested; there is no provider-free business-behavior stand-in here.                              |
| Chat to Settings                                              | Follow provider/model setup, scheduled-task or connection links described in [Settings entry paths](settings.md#entry-paths-and-journeys).                                                                                                                                                                                                      | Correct settings section and scope; use Escape/back navigation to return to the fixture thread.                                                                                                  |

In a message with a top-level thread, a fork and delegated threads, check
that only the delegated links show **SUB** after the title (icon, name, then
tag). Include an archived child and a child on a linked machine. Narrow the view
until a long title truncates. The tag should remain visible. Copy the link and
open it to verify the original title and destination. The composer and sent
thread references share the same chip. A title alone cannot establish
delegation on older servers.

Right-click a resolved thread reference in a fixture conversation and open
**Assign thread**. Choose a Workstream, reopen the menu to confirm the checked
choice, then choose **Unassigned** to restore the original state. On macOS,
select link text before right-clicking to check placement above **Show Writing
Tools** when macOS offers it. With a linked environment, use a fixture with
distinct source and destination threads and check the assignment on the
destination.

## Evidence record

Original navigation source check: **2026-10-20**, Jones Code
`e7527d88ef438daa443e49a84d59e9891415918b`. Route and caller inspection found the
paths above; no navigation journey was executed in that documentation lane.
Those rows remain `unverified`. Runtime verification was `blocked` in that lane by the absence of
an owned running candidate, paired test tab and seeded scenarios. Build,
viewport/device/text size, harness run and capture artifacts: **none**.

The primary verification owner must supply those prerequisites and record
expected versus observed outcomes for each exercised row. Native, provider,
remote-connection and deeper panel states remain gaps. This is a partial map
addition, not a full maintenance pass or a product defect finding.

### Working includes Waiting

Use the common isolated-home recipe with two connected-idle Waiting threads
pinned in distinct order and an ordinary idle control. On All, record their
order and the Working count. Click the status pill once: both Waiting rows must
remain in pin order and count as Working. Double-click within 250 ms: both must
vanish while the idle control remains. Click once to return to All and verify
the original order. Projection fixtures prove renderer behavior only.

The primary Browser check verified this journey on October 23, 2026 using
base `7f5caa1eb1255e228d44a88c37f5a9d78227cd19` plus the Working/Waiting
classifier change, at 1280×800 CSS pixels, device scale 2, light theme and default
text size. Before the change the two Waiting rows counted as zero and vanished
on Working; afterward they counted as two, stayed in pin order, and were hidden
by double-click. Both filter variants and input/approval precedence have focused
model and browser tests. The live journey used the current sidebar; legacy,
native mobile, packaged desktop and provider execution were not exercised.

### Needs input filter and open response

Use the common isolated-home recipe with two schema-valid synthetic threads:
a completed, acknowledged review with an old proposed plan and no request, and
a completed run with an explicit pending message-mode user-input request.
Follow the SQLite fixture skill; direct projection data proves rendering only.
Open the explicit-action thread, cycle the header from all to working to Needs
input with more than 250 ms between clicks, and type into **Your answer**.
Expect only the explicit-action row, its actionable instruction, an open response
field and an enabled **Send** button. Do not submit without separately scoped
provider execution. Clear the typed draft to reset; preserve the owned fixture
and captures for review, and stop only the captured development-server session.

This bounded journey was **verified** on **2026-10-20** in the shared web renderer
at 1280×800, light theme and default text size, using Jones Code collaborative
Browser and the documented Node 24.13.1/Vite development runner. Candidate
`7fd787fe9aa6ca9776b1635d576d5bb9b65eb668`, with this map-only edit, contains
the observed application source. The explicit instruction rendered, the stale review was excluded, and
typing enabled Send. Before/after captures are retained in
[PR #453](https://github.com/Jones-Systems/Jones-Code/pull/453).

The legacy filter is covered by its affected model tests, not this manual
journey. Native desktop/mobile, text enlargement, real provider delivery and
other navigation entries remain unverified here. Serialized request creation,
completion/recovery persistence, answer acceptance and dismissal use separate
command integration tests; this projection fixture does not qualify them.

### Settled-thread notification details

Use the isolated development origin and its local-storage settlement inbox to
seed synthetic entries with short titles, a long unbroken title, short notes,
a long continuation note and one entry without notes. Never reuse live notices.
The shared renderer's settlement coordinator and toast provider own this overlay;
the native mobile overlay is a separate consumer.

Expand **Show settled threads** or seed a single thread with notes. Both lists
grow with their content up to 30 rem (480 px with the default font size) and
scroll within the available viewport height. This is three times the ordinary
expandable toast limit. Width can reach twice the initial width within the
viewport gutters. Short content stays at its natural height.

Check that a project icon precedes the linked title and that an assigned
Workstream appears on the right. Selecting the Workstream focuses it in the
sidebar. Notes start expanded and wrap across lines using the chat Markdown
renderer. Try bold text, inline code, a thread link and a file chip. Opening a
file in the panel also opens the settled thread when it is off-screen.

Drag a title out of the notice. Dropping it on the composer adds a mention and leaves
the thread settled; dropping it on a Workstream moves and un-settles it. A release
back on the notice does nothing, and neither drop opens the thread.

Click the card background or non-interactive note text to toggle a row, or
use the chevron from the keyboard. Selecting text and using links or buttons
keeps the row's current state. Reopen the list and publish another synthetic
entry to check that row choices survive. Check an ordinary expandable toast's
height, then dismiss the synthetic notice.

Add an `answer` to a seeded entry to see the separate **Thread answer** notice. Check
that a second answer collapses both into one list, that each row's **X** is visible
without hovering, and that clearing settled threads leaves the answers.

In the native overlay, check the viewport-limited scroll area, project icons,
saved Workstream labels and multiline Markdown. Tap exposed card space or the
chevron to toggle notes. Thread links open through mobile navigation and web
links open externally.

Record the candidate, viewport, theme, text stress, measured widths and interaction
captures in the change's PR evidence. This local-storage fixture proves renderer
behavior; it does not prove settlement detection, backend persistence, native
notification delivery, or the separate React Native overlay.

### Sub-agent account glyphs

Individual timeline links and collapsed sub-agent groups both render
`EnvironmentSubagentAvatar` in `V2LifecycleRow.tsx`. A matching local provider
catalog entry supplies the same resolved account name as the composer; the
Jones `ProviderAccountGlyph` draws its provider mark behind outlined initials.
Remote children, mismatched drivers and missing catalog entries retain their
existing fallback. Timeline initials are neutral and do not read usage limits.

Focused browser verification on **2026-10-21** used the production avatar with
an isolated synthetic provider atom, four Codex/Claude account instances, a
three-avatar group and a remote child. Comparison source was
`34716429f0a5265f3f993caa07a1f4fb850921c1`; candidate changed only the glyph and
identity-selection hook described above. Comparable captures used 1280×800 CSS
pixels, device scale 2, dark theme; a 375×812 light-theme capture additionally
verified wrapping and no horizontal overflow. Grouped rendered label bounds
were 11.41 CSS pixels wide with centers 18 pixels apart. Status dots remained
above the label; clicking the surrounding synthetic row reached its handler.
This verifies avatar rendering and pointer pass-through, not live child-thread
navigation, provider execution, native mobile, or packaged desktop behavior.
PR attachments retain the reviewed before/after evidence. The temporary browser
fixture was removed after capture; no live application state was used.

## Popping out a request

With a pending question or destructive approval in a synthetic thread, open
**Pop out** from its inline card. Repeat from the notification dock while
another thread is open. The desktop panel should contain only the popped-out
requests. In a browser, an older desktop shell or a failed open, look for the
floating card above the workspace. The source thread and thread count stay put.

Edit an answer, or untick an item and type a note. Close the native window,
use **Dock back**, or reload the main window. Check that the pending request
and its edits return to the thread or dock. Open it again and use the title to
visit its thread. Answering from the panel should resolve only that request.
The [coordinator](../../apps/web/src/jones/attentionNotifications/AttentionNotificationCoordinator.tsx)
shares the thread's question and approval controls. Browser tests cover
fallback and draft recovery. Native window behavior requires a separate
desktop run with isolated synthetic state.

## Structured owner questions

`t3_request_user_response` accepts a brief Markdown instruction or 1–5 structured
questions, with optional impact descriptions on choices. Involved context belongs
in the preceding chat message. Web and desktop share the question card; mobile
uses the same sequential answer semantics. Existing routed Markdown keeps PR and
thread links actionable. Web/desktop question bodies also preserve single authored
line breaks, alongside Markdown paragraphs, emphasis, lists and fenced code.
Exercise a question with one labelled section per line; each section must start
on a new rendered line and its answer choices must remain reachable.

Start with nothing selected. Clicking a single-choice option or its digit shortcut
commits that answer, advances to an unanswered question, and sends when every
question has an answer. Multi-select choices remain editable until **Continue**
or **Send**; custom text uses those explicit controls. The progress buttons beside
`i/N` jump to any question and expand a collapsed card, including its current
question. **Back**, jumps and collapse preserve drafts. On the final question,
**Send** remains blocked until every question has an answer, with a reason naming
the first missing answer. Native permission prompts remain separate.

For message-mode owner requests, text supplements a selected choice as a note;
**Sends:** previews the reply. **Clear choice** keeps the text as the whole answer.
Enter keeps its existing response-field behavior. Enter notes before clicking a
choice to include them in the immediate reply; custom-text replies still use
**Continue** or **Send**. Replies
have no length cap; the field scrolls after ten lines on web and within a bounded
height on mobile. Live provider questions keep their existing replacement and
field-key semantics, with single-choice submission on selection.
Action handoffs can request `defaultDone: true` to supply a normal **Done** option
when no explicit choices are provided. Specific completion and known-blocker
choices use the same rows and always retain free text. Legacy requests that omit
this opt-in retain their original normalized payload and retry identity.

Evidence: focused automated contracts, server delivery, helper and headless-browser
checks cover these behaviors. Integrated renderer journeys and native mobile
checks are **pending root verification** on the candidate revision; the earlier
Needs-input-count fixture without a visible card proves no answering journey.
Packaged desktop is **unverified**. Gallery publication is out of scope.
