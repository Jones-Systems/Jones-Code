# Thread Checklists

Each thread can hold persistent checklists saved on the environment server that owns that thread. Check state, sections, statuses, notes, details, and order survive reloads and restarts and sync live across connected web, desktop, and mobile clients.

A thread can hold several named checklists, such as a release plan and a QA pass. The first one is the thread's primary checklist.

## Checking items off

The side panel opens **By status** so you can see what needs attention first.

- **Needs you** means a decision, approval, or input is yours.
- **Blocked** marks a problem that stops progress.
- **To do** covers active or queued work.
- **Waiting** means work is progressing elsewhere, such as a CI run or a review.
- **Done** marks completed work.

Select a status to see only those items. Empty filters disappear. Finishing the last item in a filter returns you to **All**. Expand the completed group or select **Done** to see all completed items.

Checking an item moves it to the bottom of its section. Unchecking it returns it to **To do** and restores its earlier place in that section.

## Subtasks

Choose **Add subtask** (+) beside a task in the panel or chat card, type the next step, and press Enter. On mobile, tap **Add subtask** in the checklist sheet. These controls appear when the server supports subtasks.

A subtask has its own checkbox, status, note and details. Checking the parent leaves its subtasks alone. Finishing every subtask leaves the parent for you to check. Both count toward progress.

- Select the count beside a task to hide or show its subtasks. In **All**, they travel with their parent. A status filter finds each matching subtask and shows its parent’s name.
- Move the parent to change the section for the whole group. Subtasks can move up or down within that group. Completed subtasks move below their unfinished siblings.
- Removing a parent removes its subtasks too. **Remove completed** keeps a checked parent while any of its subtasks are unfinished.

## Side panel and Thread Details

On web and desktop, open **Thread Details** and select **Checklist** (directly below **Start Side Chat**) to open the checklist in the right panel. When items exist, the Thread Details row displays completion progress (`done/total`) across every checklist and highlights owner requests, blockers, and pending work. You can also open the Checklist surface from the right panel's `+` menu (`C`).

Use the options beside **Add** to choose a section and status, add a short note, or enter longer **Details**. In notes and details, start each bullet on a new line with `- `, `* `, or `• `. Expand **Details** on an item to read its breakdown. Older servers still support grouping, filters, and bullet notes. **Needs you** and **Details** become available when the environment server supports them.

To reorder, choose **By section** and **All**, then drag an item or use the move controls while editing it. Completed items stay below unfinished work.

When a thread has more than one checklist, tabs at the top of the panel switch between them. Use **New checklist** to start another, click the title to rename it, and use **Delete checklist** in the panel menu to delete the one shown.

On mobile, threads with checklist items show a compact pill for each checklist below the header. Each pill opens a native sheet for checking, adding, and removing items.

## Checklists in the chat

An agent can show a checklist in the conversation as a live card. The card shows the same checklist as the side panel: check items off in either place and both update. The card shows short notes. Use **Open in side panel** to expand details and edit items.

## Agent tools

Agents running inside Jones Code manage a thread's checklists with `t3_thread_checklist_read` and `t3_thread_checklist_update` (`set`, `add_items`, `update_items`, `remove_items`, `reorder`, `set_title`, `create_checklist`, `clear`). Calls without a `checklistId` act on the primary checklist; `create_checklist` starts another one. `showInChat: true` shows the checklist as a live card in the chat. On `set`, `preserveExistingState` defaults to `true`, so user checkoffs survive when item IDs or normalized text match and `status`/`checked` are omitted.

Use `status: "needs_you"` when the owner needs to act. Put the summary in `note` and a longer breakdown in `details` (up to 4,000 characters). Omit `details` to keep it on a patch or a state-preserving `set`. Send `null` to clear it. `t3_thread_checklist_update` results list every item without its details and name the items that have details in `detailsOmittedItemIds`; use `t3_thread_checklist_read` to see them.

Set `parentId` on a draft or an `update_items` patch to nest an item under a top-level task in the same checklist. Give the parent an explicit `id` when creating both together. Omit `parentId` to preserve nesting on a patch or state-preserving `set`. Use `null` to return an item to the top level. The `remove_items` result includes all removed IDs in `removedItemIds`, including subtasks.

## CLI

The `t3 checklist` command talks to the running server using ordinary authentication and defaults `--thread` to `$T3CODE_THREAD_ID`. Every command except `list` and `create` accepts `--checklist ID` and otherwise acts on the primary checklist:

- `t3 checklist list [--thread ID] [--json]`
- `t3 checklist create <title> [--id ID]`
- `t3 checklist show [--thread ID] [--json]`
- `t3 checklist add <text>... [--id ID] [--parent ID] [--section S] [--status open|needs_you|waiting|blocked|done] [--note N] [--details D] [--title T]`
- `t3 checklist check <item>...` / `t3 checklist uncheck <item>...`
- `t3 checklist update <item> [--parent ID | --clear-parent] [--text T] [--status S] [--section S | --clear-section] [--note N | --clear-note] [--details D | --clear-details]`
- `t3 checklist remove <item>...`
- `t3 checklist reorder <item>...`
- `t3 checklist title <title>`
- `t3 checklist set [--file PATH|-] [--title T] [--replace]`
- `t3 checklist clear --yes` deletes the checklist

Item references (`<item>`) match exact item IDs first, then 1-based numbers in `t3 checklist show` order. Scripts should pass explicit item IDs rather than display numbers. Use `--json` for machine-readable output. Like `t3_thread_checklist_update`, commands that change a checklist print it without item details; `t3 checklist show --json` includes them.
