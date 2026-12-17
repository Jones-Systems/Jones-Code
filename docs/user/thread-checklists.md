# Thread Checklists

Each thread can hold a persistent checklist saved on the environment server that owns that thread. Check state, sections, statuses, and notes survive reloads and restarts and sync live across connected web, desktop, and mobile clients.

## Side panel and Thread Details

On web and desktop, open **Thread Details** and select **Checklist** (directly below **Start Side Chat**) to open the checklist in the right panel. When items exist, the Thread Details row displays completion progress (`done/total`) and highlights waiting or blocked items. You can also open the Checklist surface from the right panel's `+` menu (`C`).

Inside the checklist panel, you can add items with optional sections, statuses (`open`, `waiting`, `blocked`, `done`), and notes; check or uncheck items directly; edit items inline (sending only changed fields); reorder items by dragging or keyboard controls; filter by All, To do, Waiting/Blocked, or Done; rename the checklist; remove completed items; or delete the checklist with inline confirmation.

On mobile, threads with checklist items show a compact checklist pill below the header that opens a native sheet for checking, adding, and removing items.

## Agent tools

Agents running inside Jones Code manage a thread's checklist with `t3_thread_checklist_read` and `t3_thread_checklist_update` (`set`, `add_items`, `update_items`, `remove_items`, `reorder`, `set_title`, `clear`). On `set`, `preserveExistingState` defaults to `true`, so user checkoffs survive when item IDs or normalized text match and `status`/`checked` are omitted.

## CLI

The `t3 checklist` command talks to the running server using ordinary authentication and defaults `--thread` to `$T3CODE_THREAD_ID`:

- `t3 checklist show [--thread ID] [--json]`
- `t3 checklist add <text>... [--id ID] [--section S] [--status open|done|waiting|blocked] [--note N] [--title T]`
- `t3 checklist check <item>...` / `t3 checklist uncheck <item>...`
- `t3 checklist update <item> [--text T] [--status S] [--section S | --clear-section] [--note N | --clear-note]`
- `t3 checklist remove <item>...`
- `t3 checklist reorder <item>...`
- `t3 checklist title <title>`
- `t3 checklist set [--file PATH|-] [--title T] [--replace]`
- `t3 checklist clear --yes`

Item references (`<item>`) match exact item IDs first, then 1-based numbers in `t3 checklist show` order. Scripts should pass explicit item IDs rather than display numbers. Use `--json` for machine-readable output.
