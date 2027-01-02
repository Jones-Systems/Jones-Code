# Messages and context

## Attach files

Drag, paste or pick up to 100 files. Mobile also accepts shares from other apps. Uploads start immediately on the thread's machine. Wait for them to finish before sending or reloading.

- Images allow 10 MiB each and 80 MiB total. Other files allow 50 MiB each, up to 2 GiB on web and desktop for local or direct LAN/Tailscale connections. Provider limits still apply. Most agents get a video path. [Antigravity](./providers-antigravity.md#skills-and-attachments) can send video to Gemini.
- On local desktop, **Folder…** gives the agent a path without uploading.
- When answering an agent's **question**, choose **Attach files**, paste an image or tap the mobile attachment button. Only custom answers support files. The 100-file limit covers the entire set of answers. The agent gets saved paths.
- Messages allow 120,000 characters. Pastes of 32 KiB or more become files. `Cmd/Ctrl+Shift+V` pastes inline and **skips [secret detection](./secrets.md)**.

Open a file chip to preview. **Unlock** uses the password on your device. Save a copy before the host file moves or disappears. Right-click media or long-press on mobile for save options. Pause a video for **Copy video frame**.

## Reference work

- Select reply or plan text and choose **Cite**. Select the quote to add a comment. Change live formatting in **Settings → Chat → Rich text composer**.
- Type `@` for a thread, project path or model. A mention leaves the workspace and model unchanged. Agents read referenced threads on demand. On web and desktop, you can also drop a sidebar thread or paste its link into a message or a custom answer.
- On web and desktop, type `#` and a PR number or search term.

## Context in your message

On web and desktop, a thread reference includes its title, ID, source computer and a snapshot of recent conversation. It can include up to three recent exchanges with tool activity and six earlier input and reply pairs. Long messages and tool results are shortened and omissions are marked. Reasoning and attached file contents are excluded. Each excerpt allows up to 16,000 characters, with 32,000 shared across a message. Adding the same reference again keeps its original excerpt.

A reference works across computers without uploading a transcript file. If the source is offline or lacks excerpt support, the chip keeps its identity. To read more history from another computer, the agent needs an accessible [link to the source](./remote-access.md#link-another-environment). If neither the excerpt nor a live read is available, reconnect and reattach the thread or remove the reference.

## Answer questions

On web and desktop, answer in the question card. Your message draft stays separate and editable. You can pop the question out and dock it again. Custom answers accept files in place of text or alongside it. Submitted files stay in history until you revert past the answer or delete the thread. Thread references in answers use the same excerpt limits as messages.

## Send while the agent is working

Choose **Settings → Chat → Follow-up behavior → Queue** for the next safe tool boundary or turn, or **Steer** to change the current one where supported. For the opposite action, press `Cmd/Ctrl+Enter` (add Shift if that's your send shortcut) or long-press Send on mobile.

Find queued messages below the conversation or above the mobile composer. **Edit** preserves your draft. **Remove** cancels. **Send now** steers immediately, except for slash commands that must wait. On web and desktop, `Option/Alt+Up` at the start of the draft edits the newest queued message.

Drag queued messages to reorder them. On supported servers, **Steer all** sends compatible queued messages together to the running agent, keeping their order and individual history entries. Messages beyond the batch limit stay queued. Use `Cmd/Ctrl+Shift+Enter` to steer the oldest queued message. Move focus outside the composer first if that shortcut sends your draft.

On the web and desktop, a sent message stays on this device until its server confirms it, even if the app reloads. **Waiting for confirmation** means it may have arrived: open its thread to check, then **Retry**, **Copy** or **Dismiss** it. Retry sends the same message, never a second one.

If the agent refuses your steer, or its turn fails before reading it, the message returns to the queue and is sent once. If it is unclear whether the agent got it, such as after a provider error, a Stop or a restart, the thread shows "Steer delivery not confirmed" with the text. You decide whether to send it again. **Steer all** shows one notice for each message.

When Codex automatically continues a thread on another account, waiting messages move with it and show the new account. A message sent to an account you picked stays there. To choose the account of a waiting message, edit it and pick a model under that account, even one already selected. Changing only the text or an option leaves the account choice as it was. If the message changed elsewhere while you were editing, saving asks you to review it first. An older app that cannot make this check may not save over an earlier edit.

After a stop or restart, choose **Resume** in an empty composer to release paused messages. Mobile queues offline and resumes uploads on reconnect. If another device deleted the thread in the meantime, the unsent message stays in the thread list as a draft.

## Review external voice prompts

On web and desktop, open **More → Prompts** in the sidebar. Prompts collects work from
your voice source and from work queues on the servers you are connected to. It
does not record audio. Choose a source from the header when more than one server
has prompts. Pending and Queued show counts once their sources report. A `+`
means the sample may hold more, and a `?` means a source could not be read.

- **Pending** holds voice prompts before release. Select a prompt to see where it
  is going and what you can do. Held prompts release after their countdown.
  Pause a prompt when you need more time, and double-click its text or choose
  **Edit** to change it. Editing holds release until you save or cancel; both
  leave the prompt paused. Resume when you are ready, or use **Save and send**.
- **Queued** lists released prompts and queue requests that have not been handed
  to a thread yet. It is read-only. The queue sample says when it was read; use
  **Refresh queue** for a newer one.
- **Sent** lists prompts whose handoff to a thread is confirmed. Sent does not
  mean the work is finished. This sample does not provide a full history.

Search within the loaded sample or click a Workstream badge to filter. Open a
row’s prompt link to share that prompt and stage. Workstream labels show whether
the association came from the thread, a voice suggestion, or the queue.

The progress list in each prompt shows only what was observed. Closing the page
does not resume an edit hold. If a result is uncertain, check the current state
before acting again; Prompts never retries it for you.

## Prompt stash

On web and desktop, `Cmd/Ctrl+S` stashes a draft after uploads finish. Press it in an empty composer to restore. Uploaded files require the original environment and expire after 24 hours. Choose **Attach again** if needed. Use Up and Down in an empty composer to recall sent prompts.

## Edit an earlier prompt

Choose **Edit from here** on web or desktop. **Revert and keep changes** rewinds the conversation and preserves files. **Revert files too** restores the checkpoint, **discarding your own later edits**. It requires an unshared worktree. Rewind needs provider support and can't undo external actions.

## Commands and skills

Type `/` for commands or `$` for [skills](./tools.md). Use `:skill-name` to insert editable local instructions. Start provider commands at the beginning of a message.

- `/compact` reduces context where supported. `/clear` starts a new session with earlier messages still visible.
- `/fork` starts another thread through the last completed reply. Use [side chats](./thread-sidebar.md#side-chats) for a quick question.
- If a tool change hasn't applied, run **Restart agent session** from the command palette.

## Goals

With Codex, Claude, and OpenCode 2.2.5+, send `/goal <criteria>` (for example, `/goal all tests in packages/api pass`) so the agent keeps working across turns until the goal is met.

- `/goal` shows the current goal; `/goal clear` removes it.
- Codex and OpenCode support `/goal pause` and `/goal resume` (stopping pauses the goal).
- If a usage limit stops a Codex goal, the goal continues when the thread automatically moves to another account or resumes after the reset. A goal you paused, replaced or changed in the meantime stays as you left it. If Jones Code cannot confirm the goal is unchanged, it leaves it stopped and says so in the thread. Send `/goal resume` to continue.
- On Claude, stopping ends the current turn but keeps the goal active for your next message.
- Sending a new goal or `/goal resume` while working interrupts the current turn unless queued; `/goal clear` and `/goal pause` interrupt only when the agent is actively working on the goal.

## Custom models and defaults

Choose a default in **Settings → Threads** on web or desktop. A project's available default takes priority over the environment's. Without either, Jones Code tries your last selection. Add unlisted models in the provider’s **Models** section under **Settings → Providers** except for Antigravity.

Use Tab or Right Arrow to accept a suggested prompt (space on mobile) or Escape to dismiss. Suggestions use your plan. Disable **Settings → Threads → Suggest next prompt** to stop requests.

On web and desktop, open the composer's provider and model control to choose an
account, search models, and set model options. Favorites appear first, even when
you have not added any yet. Star models you want to keep there. The account badge
distinguishes accounts that offer the same model.

When you switch accounts with a shortcut, the composer keeps your current model
if both accounts use the same provider and the new account supports it.
Otherwise it tries the model remembered for that account, then the account's
default model. Hover over a shortcut to see which model it will select.

Account shortcuts remain available below the composer,
including in narrow windows. Choices that cannot be used are disabled. For
supported models, **M**, **H**, and **E** beside the model control select reasoning
effort, and the lightning control toggles Fast mode. Double-click the lightning
control within 250 ms to select Ultrafast, then click once to return to Standard.
Double-click **M** for Low or **E** for Max. These gestures are available when the
model offers the corresponding option. Permissions are always available at the
bottom of the model menu. A nondefault permission selection also appears beside
the composer controls.

Changing an existing thread's provider, model, or options supersedes earlier settings
saved by its agent, including work still waiting to start. Your choice stays saved
until a later change; the agent can still save a new selection for future turns.
An already admitted turn keeps its selection until a supported transition or its
next turn. **Steer all** explicitly targets the currently running agent.

## Switch providers

When switching providers or resuming a fork without native history, repeat essential constraints and reattach files. The new session gets selected history, prioritizing the original request and recent turns. It can retrieve older messages. Attachments and reasoning traces don't transfer. Set `T3CODE_CONTEXT_HANDOFF_TOKEN_CAP` on the server to change the initial allowance (default 16,000 tokens, range 1,024–64,000).

## Activity log

Expand a step to inspect commands and output or **Open diff**. Under **Settings → Chat → Tool calls in chat** (**Appearance** on mobile), hide successful calls or select **Zen** to hide intermediate messages too. Approvals, questions and errors remain visible.

On web and desktop, **Settings → Chat → Screen reader announcements** reads progress. **Screen reader window title** exposes thread and project names on shared screens.

## Files outside the workspace

Following an agent's file link to a file outside the workspace opens it read-only. External HTML files cannot load neighboring scripts, styles, or images.

On web and desktop, a file link can name a different Jones Code computer.
Click it to open the original file in a dialog, or in the right panel if you
[chose that for file links](./source-control.md#workspace-files). The app uses your
existing connection to that computer and its file-read permission. It does not
save a copy to your workspace. If that computer is disconnected, reconnect it
and open the link again.

## Read replies aloud

In **Settings → Voice → Read aloud**, choose a device voice, download a model on the environment or select a paid provider. Cloud voices send reply text through your environment to that provider. Check local model licenses before commercial use. Choose **Read aloud** beside a reply to start or stop, or select text → **Read from here**. For dictation see [Voice input](./voice-input.md).
