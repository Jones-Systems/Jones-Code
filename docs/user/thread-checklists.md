# Thread Checklists

Each thread can hold persistent checklists saved on the environment server that owns that thread. Check state, sections, statuses, notes, and order survive reloads and restarts and sync live across connected web, desktop, and mobile clients.

A thread can hold several named checklists, such as a release plan and a QA pass. The first one is the thread's primary checklist.

## Checking items off

Checking an item off crosses it out and moves it to the bottom of its section, so the work still to do stays on top. Unchecking it puts it back where it was. The new order is saved, so it is the same after a reload and on other devices. The **To do** filter keeps an item you just checked visible until you change the filter or switch checklists, so you can undo a mis-click.

## Side panel and Thread Details

On web and desktop, open **Thread Details** and select **Checklist** (directly below **Start Side Chat**) to open the checklist in the right panel. When items exist, the Thread Details row displays completion progress (`done/total`) across every checklist and highlights waiting or blocked items. You can also open the Checklist surface from the right panel's `+` menu (`C`).

Inside the checklist panel, you can add items with optional sections, statuses (`open`, `waiting`, `blocked`, `done`), and notes; check or uncheck items directly; edit items inline; reorder items by dragging or keyboard controls; filter by All, To do, Waiting/Blocked, or Done; rename the checklist; or remove completed items. A done item can only move among the done items of a section.

When a thread has more than one checklist, tabs at the top of the panel switch between them. Use **New checklist** to start another, click the title to rename it, and use **Delete checklist** in the panel menu to delete the one shown.

On mobile, threads with checklist items show a compact pill for each checklist below the header. Each pill opens a native sheet for checking, adding, and removing items.

## Checklists in the chat

An agent can show a checklist in the conversation as a live card. The card shows the same checklist as the side panel: check items off in either place and both update. Use **Open in side panel** on the card for the full set of controls.

## Agent tools

Agents running inside Jones Code manage a thread's checklists with `t3_thread_checklist_read` and `t3_thread_checklist_update` (`set`, `add_items`, `update_items`, `remove_items`, `reorder`, `set_title`, `create_checklist`, `clear`). Calls without a `checklistId` act on the primary checklist; `create_checklist` starts another one. `showInChat: true` shows the checklist as a live card in the chat. On `set`, `preserveExistingState` defaults to `true`, so user checkoffs survive when item IDs or normalized text match and `status`/`checked` are omitted.

## CLI

The `t3 checklist` command talks to the running server using ordinary authentication and defaults `--thread` to `$T3CODE_THREAD_ID`. Every command except `list` and `create` accepts `--checklist ID` and otherwise acts on the primary checklist:

- `t3 checklist list [--thread ID] [--json]`
- `t3 checklist create <title> [--id ID]`
- `t3 checklist show [--thread ID] [--json]`
- `t3 checklist add <text>... [--id ID] [--section S] [--status open|done|waiting|blocked] [--note N] [--title T]`
- `t3 checklist check <item>...` / `t3 checklist uncheck <item>...`
- `t3 checklist update <item> [--text T] [--status S] [--section S | --clear-section] [--note N | --clear-note]`
- `t3 checklist remove <item>...`
- `t3 checklist reorder <item>...`
- `t3 checklist title <title>`
- `t3 checklist set [--file PATH|-] [--title T] [--replace]`
- `t3 checklist clear --yes` deletes the checklist

Item references (`<item>`) match exact item IDs first, then 1-based numbers in `t3 checklist show` order. Scripts should pass explicit item IDs rather than display numbers. Use `--json` for machine-readable output.
