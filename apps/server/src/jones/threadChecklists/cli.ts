import {
  THREAD_CHECKLIST_MAX_ITEMS,
  type ThreadChecklist,
  type ThreadChecklistItem,
  ThreadChecklistItemStatus,
  ThreadChecklistTitle,
  ThreadChecklistToolItemDraft,
  ThreadChecklistToolResult,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag } from "effect/cli";

import { projectLocationFlags } from "../../cli/config.ts";
import {
  jsonFlag,
  printJson,
  reportThreadErrors,
  type ThreadTools,
  ThreadUsageError,
  withThreadTools,
} from "../../cli/thread.ts";

const decodeThreadId = Schema.decodeUnknownEffect(ThreadId);
const decodeItemStatus = Schema.decodeUnknownEffect(ThreadChecklistItemStatus);

const ChecklistSetObject = Schema.Struct({
  title: Schema.optionalKey(ThreadChecklistTitle),
  items: Schema.Array(ThreadChecklistToolItemDraft).check(
    Schema.isMaxLength(THREAD_CHECKLIST_MAX_ITEMS),
  ),
});

const ChecklistSetInput = Schema.Union([
  Schema.Array(ThreadChecklistToolItemDraft).check(Schema.isMaxLength(THREAD_CHECKLIST_MAX_ITEMS)),
  ChecklistSetObject,
]);

const decodeChecklistSetJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ChecklistSetInput),
  { onExcessProperty: "error" },
);

const sharedFlags = {
  ...projectLocationFlags,
  json: jsonFlag,
  thread: Flag.String("thread").pipe(
    Flag.optional,
    Flag.withDescription("Target thread ID (defaults to $T3CODE_THREAD_ID)."),
  ),
};

const statusMarker = (status: ThreadChecklistItem["status"]): string => {
  switch (status) {
    case "done":
      return "[x]";
    case "waiting":
      return "[~]";
    case "blocked":
      return "[!]";
    case "open":
      return "[ ]";
  }
};

interface OrderedChecklistDisplayGroup {
  readonly section: string | null;
  readonly items: ReadonlyArray<ThreadChecklistItem>;
}

/** Group items in first-seen section order so CLI numbering matches the panel's visual order. */
function groupChecklistItemsForDisplay(
  items: ReadonlyArray<ThreadChecklistItem>,
): ReadonlyArray<OrderedChecklistDisplayGroup> {
  const groups: Array<{ section: string | null; items: Array<ThreadChecklistItem> }> = [];
  const byKey = new Map<string, { section: string | null; items: Array<ThreadChecklistItem> }>();
  for (const item of items) {
    const key = item.section === null ? "__none__" : `s:${item.section}`;
    let group = byKey.get(key);
    if (group === undefined) {
      group = { section: item.section, items: [] };
      byKey.set(key, group);
      groups.push(group);
    }
    group.items.push(item);
  }
  return groups;
}

export function renderChecklistText(result: ThreadChecklistToolResult): string {
  const { checklist, summary, threadId } = result;
  if (checklist === null) {
    return `No checklist on thread ${threadId}.`;
  }
  const parts = [`${summary.done}/${summary.total} done`];
  if (summary.waiting > 0) parts.push(`${summary.waiting} waiting`);
  if (summary.blocked > 0) parts.push(`${summary.blocked} blocked`);
  const lines: Array<string> = [`${checklist.title}   ${parts.join(" · ")}`];
  if (checklist.items.length === 0) {
    lines.push("  (no items)");
    return lines.join("\n");
  }

  const groups = groupChecklistItemsForDisplay(checklist.items);
  const showSectionHeaders = groups.length > 1 || groups.some((group) => group.section !== null);
  let index = 0;
  for (const group of groups) {
    if (showSectionHeaders) {
      lines.push(group.section ?? "General");
    }
    for (const item of group.items) {
      index += 1;
      const num = String(index).padStart(3, " ");
      const marker = statusMarker(item.status);
      const statusDetail =
        item.status === "waiting" || item.status === "blocked"
          ? `${item.status}${item.note ? `: ${item.note}` : ""}`
          : item.note
            ? `note: ${item.note}`
            : "";
      const suffix = statusDetail ? `   ${statusDetail}` : "";
      lines.push(`${num}. ${marker} ${item.text} (${item.id})${suffix}`);
    }
  }
  return lines.join("\n");
}

export const resolveChecklistItemRefs = Effect.fn("cli.checklist.resolveItemRefs")(function* (
  checklist: ThreadChecklist | null,
  refs: ReadonlyArray<string>,
) {
  if (checklist === null || checklist.items.length === 0) {
    return yield* new ThreadUsageError({
      detail: "This thread has no checklist items. Create items first with `t3 checklist add`.",
    });
  }
  const ordered = groupChecklistItemsForDisplay(checklist.items).flatMap((group) => group.items);
  const byId = new Set(ordered.map((item) => item.id));
  const available = ordered.slice(0, 12).map((item) => item.id);
  const availableHint =
    available.length > 0
      ? ` (has: ${available.join(", ")}${ordered.length > available.length ? ", ..." : ""})`
      : "";

  const resolved: Array<string> = [];
  for (const rawRef of refs) {
    const ref = rawRef.trim();
    if (byId.has(ref)) {
      resolved.push(ref);
      continue;
    }
    if (/^[1-9]\d*$/.test(ref)) {
      const idx = Number.parseInt(ref, 10) - 1;
      const item = ordered[idx];
      if (item !== undefined) {
        resolved.push(item.id);
        continue;
      }
    }
    return yield* new ThreadUsageError({
      detail: `No checklist item '${rawRef}'${availableHint}.`,
    });
  }
  return resolved;
});

export function decodeChecklistSetPayload(rawJson: string): Effect.Effect<
  {
    readonly title?: string;
    readonly items: ReadonlyArray<ThreadChecklistToolItemDraft>;
  },
  ThreadUsageError
> {
  return decodeChecklistSetJson(rawJson).pipe(
    Effect.map((decoded) =>
      "items" in decoded
        ? {
            ...(decoded.title !== undefined ? { title: decoded.title } : {}),
            items: decoded.items,
          }
        : { items: decoded },
    ),
    Effect.mapError(
      (cause) =>
        new ThreadUsageError({
          detail:
            'Invalid checklist JSON. Provide an array of items or { "title"?, "items": [...] }.',
          cause,
        }),
    ),
  );
}

export const validateChecklistAddInput = Effect.fn("cli.checklist.validateAddInput")(
  function* (input: { readonly texts: ReadonlyArray<string>; readonly id: Option.Option<string> }) {
    const cleaned = input.texts.map((text) => text.trim()).filter((text) => text.length > 0);
    if (cleaned.length === 0) {
      return yield* new ThreadUsageError({
        detail: "Provide at least one non-empty item text.",
      });
    }
    if (Option.isSome(input.id) && cleaned.length > 1) {
      return yield* new ThreadUsageError({
        detail: "--id can only be used when adding a single item.",
      });
    }
    return cleaned;
  },
);

export function validateChecklistClearInput(input: {
  readonly yes: boolean;
}): Effect.Effect<void, ThreadUsageError> {
  if (!input.yes) {
    return Effect.fail(
      new ThreadUsageError({
        detail: "Pass --yes to confirm deleting this thread's checklist.",
      }),
    );
  }
  return Effect.void;
}

const resolveThreadId = Effect.fn("cli.checklist.resolveThreadId")(function* (
  flagThread: Option.Option<string>,
) {
  const raw = Option.isSome(flagThread)
    ? flagThread.value.trim()
    : (yield* HostProcess.Environment).T3CODE_THREAD_ID?.trim();
  if (!raw) {
    return yield* new ThreadUsageError({
      detail: "Pass --thread <id>, or run inside a T3 thread.",
    });
  }
  return yield* decodeThreadId(raw).pipe(
    Effect.mapError(
      (cause) => new ThreadUsageError({ detail: `Invalid thread ID '${raw}'.`, cause }),
    ),
  );
});

const parseStatusOption = Effect.fn("cli.checklist.parseStatus")(function* (
  raw: Option.Option<string>,
) {
  if (Option.isNone(raw)) return undefined;
  return yield* decodeItemStatus(raw.value.trim()).pipe(
    Effect.mapError(
      (cause) =>
        new ThreadUsageError({
          detail: `Invalid status '${raw.value}'. Expected open, done, waiting, or blocked.`,
          cause,
        }),
    ),
  );
});

const readChecklistTool = (tools: ThreadTools, threadId: ThreadId) =>
  tools.call("t3_thread_checklist_read", { threadId }, ThreadChecklistToolResult);

const updateChecklistTool = (tools: ThreadTools, args: Readonly<Record<string, unknown>>) =>
  tools.call("t3_thread_checklist_update", args, ThreadChecklistToolResult);

const readInputText = Effect.fn("cli.checklist.readInputText")(function* (
  fileOption: Option.Option<string>,
) {
  const source = Option.getOrElse(fileOption, () => "-");
  if (source === "-") {
    const text = yield* Stdio.Stdio.pipe(
      Effect.flatMap((stdio) => stdio.stdin.pipe(Stream.decodeText(), Stream.mkString)),
    );
    if (text.trim().length === 0) {
      return yield* new ThreadUsageError({
        detail: "No JSON input received on stdin. Pass --file <path> or pipe JSON to stdin.",
      });
    }
    return text;
  }
  const fs = yield* FileSystem.FileSystem;
  return yield* fs
    .readFileString(source)
    .pipe(
      Effect.mapError(
        (cause) =>
          new ThreadUsageError({ detail: `Could not read checklist file '${source}'.`, cause }),
      ),
    );
});

const progressSuffix = (result: ThreadChecklistToolResult) =>
  `${result.summary.done}/${result.summary.total} done.`;

const showCommand = Command.make("show", sharedFlags).pipe(
  Command.withDescription("Show the checklist for a thread."),
  Command.withHandler((flags) =>
    reportThreadErrors(
      Effect.gen(function* () {
        const threadId = yield* resolveThreadId(flags.thread);
        const result = yield* withThreadTools(
          { ...flags, clientLabel: "t3 checklist cli" },
          (tools) => readChecklistTool(tools, threadId),
        );
        if (flags.json) {
          yield* printJson(result);
        } else {
          yield* Console.log(renderChecklistText(result));
        }
      }),
    ),
  ),
);

const addCommand = Command.make("add", {
  ...sharedFlags,
  texts: Argument.variadic(Argument.String("text")),
  id: Flag.String("id").pipe(
    Flag.optional,
    Flag.withDescription("Stable item ID (single item only)."),
  ),
  section: Flag.String("section").pipe(
    Flag.optional,
    Flag.withDescription("Optional section name."),
  ),
  status: Flag.String("status").pipe(
    Flag.optional,
    Flag.withDescription("Initial status: open, done, waiting, or blocked."),
  ),
  note: Flag.String("note").pipe(Flag.optional, Flag.withDescription("Optional status note.")),
  title: Flag.String("title").pipe(
    Flag.optional,
    Flag.withDescription("Checklist title when creating a new checklist."),
  ),
}).pipe(
  Command.withDescription("Add one or more items to a thread's checklist."),
  Command.withHandler((flags) =>
    reportThreadErrors(
      Effect.gen(function* () {
        const threadId = yield* resolveThreadId(flags.thread);
        const texts = yield* validateChecklistAddInput({ texts: flags.texts, id: flags.id });
        const status = yield* parseStatusOption(flags.status);
        const section = Option.map(flags.section, (value) => value.trim()).pipe(
          Option.filter((value) => value.length > 0),
          Option.getOrUndefined,
        );
        const note = Option.map(flags.note, (value) => value.trim()).pipe(
          Option.filter((value) => value.length > 0),
          Option.getOrUndefined,
        );
        const title = Option.map(flags.title, (value) => value.trim()).pipe(
          Option.filter((value) => value.length > 0),
          Option.getOrUndefined,
        );
        const id = Option.map(flags.id, (value) => value.trim()).pipe(
          Option.filter((value) => value.length > 0),
          Option.getOrUndefined,
        );

        const items = texts.map((text) => ({
          ...(id !== undefined ? { id } : {}),
          text,
          ...(status !== undefined ? { status } : {}),
          ...(section !== undefined ? { section } : {}),
          ...(note !== undefined ? { note } : {}),
        }));

        const result = yield* withThreadTools(
          { ...flags, clientLabel: "t3 checklist cli" },
          (tools) =>
            updateChecklistTool(tools, {
              threadId,
              action: "add_items",
              ...(title !== undefined ? { title } : {}),
              items,
            }),
        );
        if (flags.json) {
          yield* printJson(result);
        } else {
          yield* Console.log(
            `Added ${items.length} item${items.length === 1 ? "" : "s"}. ${progressSuffix(result)}`,
          );
        }
      }),
    ),
  ),
);

const makeCheckCommand = (name: "check" | "uncheck", checked: boolean) =>
  Command.make(name, {
    ...sharedFlags,
    items: Argument.variadic(Argument.String("item")),
  }).pipe(
    Command.withDescription(
      checked
        ? "Mark one or more checklist items as done (by item ID or 1-based number)."
        : "Mark one or more checklist items as open (by item ID or 1-based number).",
    ),
    Command.withHandler((flags) =>
      reportThreadErrors(
        Effect.gen(function* () {
          if (flags.items.length === 0) {
            return yield* new ThreadUsageError({
              detail: `Provide at least one item ID or number to ${name}.`,
            });
          }
          const threadId = yield* resolveThreadId(flags.thread);
          const { itemIds, result } = yield* withThreadTools(
            { ...flags, clientLabel: "t3 checklist cli" },
            (tools) =>
              Effect.gen(function* () {
                const current = yield* readChecklistTool(tools, threadId);
                const resolvedIds = yield* resolveChecklistItemRefs(current.checklist, flags.items);
                const updated = yield* updateChecklistTool(tools, {
                  threadId,
                  action: "update_items",
                  updates: resolvedIds.map((itemId) => ({ itemId, checked })),
                });
                return { itemIds: resolvedIds, result: updated };
              }),
          );
          if (flags.json) {
            yield* printJson(result);
          } else {
            const verb = checked ? "Checked" : "Unchecked";
            yield* Console.log(`${verb} ${itemIds.join(", ")}. ${progressSuffix(result)}`);
          }
        }),
      ),
    ),
  );

const updateCommand = Command.make("update", {
  ...sharedFlags,
  item: Argument.String("item"),
  text: Flag.String("text").pipe(Flag.optional, Flag.withDescription("Updated item text.")),
  status: Flag.String("status").pipe(
    Flag.optional,
    Flag.withDescription("Updated status: open, done, waiting, or blocked."),
  ),
  section: Flag.String("section").pipe(Flag.optional, Flag.withDescription("Set item section.")),
  clearSection: Flag.Boolean("clear-section").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Remove the item's section."),
  ),
  note: Flag.String("note").pipe(Flag.optional, Flag.withDescription("Set item status note.")),
  clearNote: Flag.Boolean("clear-note").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Clear the item's status note."),
  ),
}).pipe(
  Command.withDescription("Update fields on a checklist item (by item ID or 1-based number)."),
  Command.withHandler((flags) =>
    reportThreadErrors(
      Effect.gen(function* () {
        if (Option.isSome(flags.section) && flags.clearSection) {
          return yield* new ThreadUsageError({
            detail: "Pass either --section or --clear-section, not both.",
          });
        }
        if (Option.isSome(flags.note) && flags.clearNote) {
          return yield* new ThreadUsageError({
            detail: "Pass either --note or --clear-note, not both.",
          });
        }
        const status = yield* parseStatusOption(flags.status);
        const text = Option.map(flags.text, (value) => value.trim()).pipe(Option.getOrUndefined);
        if (text !== undefined && text.length === 0) {
          return yield* new ThreadUsageError({ detail: "--text must be non-empty." });
        }
        const section = flags.clearSection
          ? null
          : Option.isSome(flags.section)
            ? flags.section.value.trim()
            : undefined;
        if (section === "") {
          return yield* new ThreadUsageError({
            detail: "--section must be non-empty; use --clear-section to clear it.",
          });
        }
        const note = flags.clearNote
          ? null
          : Option.isSome(flags.note)
            ? flags.note.value.trim()
            : undefined;
        if (note === "") {
          return yield* new ThreadUsageError({
            detail: "--note must be non-empty; use --clear-note to clear it.",
          });
        }
        if (
          text === undefined &&
          status === undefined &&
          section === undefined &&
          note === undefined
        ) {
          return yield* new ThreadUsageError({
            detail:
              "Specify at least one change (--text, --status, --section, --clear-section, --note, or --clear-note).",
          });
        }

        const threadId = yield* resolveThreadId(flags.thread);
        const { itemId, result } = yield* withThreadTools(
          { ...flags, clientLabel: "t3 checklist cli" },
          (tools) =>
            Effect.gen(function* () {
              const current = yield* readChecklistTool(tools, threadId);
              const [resolvedId] = yield* resolveChecklistItemRefs(current.checklist, [flags.item]);
              const updated = yield* updateChecklistTool(tools, {
                threadId,
                action: "update_items",
                updates: [
                  {
                    itemId: resolvedId!,
                    ...(text !== undefined ? { text } : {}),
                    ...(status !== undefined ? { status } : {}),
                    ...(section !== undefined ? { section } : {}),
                    ...(note !== undefined ? { note } : {}),
                  },
                ],
              });
              return { itemId: resolvedId!, result: updated };
            }),
        );
        if (flags.json) {
          yield* printJson(result);
        } else {
          yield* Console.log(`Updated ${itemId}. ${progressSuffix(result)}`);
        }
      }),
    ),
  ),
);

const removeCommand = Command.make("remove", {
  ...sharedFlags,
  items: Argument.variadic(Argument.String("item")),
}).pipe(
  Command.withDescription("Remove one or more checklist items (by item ID or 1-based number)."),
  Command.withHandler((flags) =>
    reportThreadErrors(
      Effect.gen(function* () {
        if (flags.items.length === 0) {
          return yield* new ThreadUsageError({
            detail: "Provide at least one item ID or number to remove.",
          });
        }
        const threadId = yield* resolveThreadId(flags.thread);
        const { itemIds, result } = yield* withThreadTools(
          { ...flags, clientLabel: "t3 checklist cli" },
          (tools) =>
            Effect.gen(function* () {
              const current = yield* readChecklistTool(tools, threadId);
              const resolvedIds = yield* resolveChecklistItemRefs(current.checklist, flags.items);
              const updated = yield* updateChecklistTool(tools, {
                threadId,
                action: "remove_items",
                itemIds: resolvedIds,
              });
              return { itemIds: resolvedIds, result: updated };
            }),
        );
        if (flags.json) {
          yield* printJson(result);
        } else {
          yield* Console.log(`Removed ${itemIds.join(", ")}. ${progressSuffix(result)}`);
        }
      }),
    ),
  ),
);

const reorderCommand = Command.make("reorder", {
  ...sharedFlags,
  items: Argument.variadic(Argument.String("item")),
}).pipe(
  Command.withDescription(
    "Reorder checklist items (listed items move to the front; unlisted items keep their order).",
  ),
  Command.withHandler((flags) =>
    reportThreadErrors(
      Effect.gen(function* () {
        if (flags.items.length === 0) {
          return yield* new ThreadUsageError({
            detail: "Provide one or more item IDs or numbers to reorder.",
          });
        }
        const threadId = yield* resolveThreadId(flags.thread);
        const result = yield* withThreadTools(
          { ...flags, clientLabel: "t3 checklist cli" },
          (tools) =>
            Effect.gen(function* () {
              const current = yield* readChecklistTool(tools, threadId);
              const resolvedIds = yield* resolveChecklistItemRefs(current.checklist, flags.items);
              return yield* updateChecklistTool(tools, {
                threadId,
                action: "reorder",
                itemIds: resolvedIds,
              });
            }),
        );
        if (flags.json) {
          yield* printJson(result);
        } else {
          yield* Console.log(`Reordered checklist. ${progressSuffix(result)}`);
        }
      }),
    ),
  ),
);

const titleCommand = Command.make("title", {
  ...sharedFlags,
  title: Argument.String("title"),
}).pipe(
  Command.withDescription("Rename a thread's checklist."),
  Command.withHandler((flags) =>
    reportThreadErrors(
      Effect.gen(function* () {
        const trimmed = flags.title.trim();
        if (trimmed.length === 0) {
          return yield* new ThreadUsageError({ detail: "Title must be non-empty." });
        }
        const threadId = yield* resolveThreadId(flags.thread);
        const result = yield* withThreadTools(
          { ...flags, clientLabel: "t3 checklist cli" },
          (tools) =>
            updateChecklistTool(tools, {
              threadId,
              action: "set_title",
              title: trimmed,
            }),
        );
        if (flags.json) {
          yield* printJson(result);
        } else {
          yield* Console.log(`Renamed checklist to "${result.checklist?.title ?? trimmed}".`);
        }
      }),
    ),
  ),
);

const setCommand = Command.make("set", {
  ...sharedFlags,
  file: Flag.String("file").pipe(
    Flag.optional,
    Flag.withDescription("Path to JSON file, or '-' to read JSON from stdin (default: stdin)."),
  ),
  title: Flag.String("title").pipe(
    Flag.optional,
    Flag.withDescription("Checklist title override."),
  ),
  replace: Flag.Boolean("replace").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Reset existing checkoffs instead of preserving matching item state."),
  ),
}).pipe(
  Command.withDescription(
    "Create or update a thread's checklist from JSON (preserves existing checkoffs unless --replace is passed).",
  ),
  Command.withHandler((flags) =>
    reportThreadErrors(
      Effect.gen(function* () {
        const threadId = yield* resolveThreadId(flags.thread);
        const rawJson = yield* readInputText(flags.file);
        const payload = yield* decodeChecklistSetPayload(rawJson);
        const titleOverride = Option.map(flags.title, (value) => value.trim()).pipe(
          Option.filter((value) => value.length > 0),
          Option.getOrUndefined,
        );
        const title = titleOverride ?? payload.title;
        const result = yield* withThreadTools(
          { ...flags, clientLabel: "t3 checklist cli" },
          (tools) =>
            updateChecklistTool(tools, {
              threadId,
              action: "set",
              ...(title !== undefined ? { title } : {}),
              items: payload.items,
              preserveExistingState: !flags.replace,
            }),
        );
        if (flags.json) {
          yield* printJson(result);
        } else {
          yield* Console.log(
            `Saved checklist "${result.checklist?.title ?? "Checklist"}". ${progressSuffix(result)}`,
          );
        }
      }),
    ),
  ),
);

const clearCommand = Command.make("clear", {
  ...sharedFlags,
  yes: Flag.Boolean("yes").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Confirm deleting the checklist."),
  ),
}).pipe(
  Command.withDescription("Delete a thread's checklist (requires --yes)."),
  Command.withHandler((flags) =>
    reportThreadErrors(
      Effect.gen(function* () {
        yield* validateChecklistClearInput({ yes: flags.yes });
        const threadId = yield* resolveThreadId(flags.thread);
        const result = yield* withThreadTools(
          { ...flags, clientLabel: "t3 checklist cli" },
          (tools) =>
            updateChecklistTool(tools, {
              threadId,
              action: "clear",
            }),
        );
        if (flags.json) {
          yield* printJson(result);
        } else {
          yield* Console.log(
            result.cleared ? `Cleared checklist on thread ${threadId}.` : "No checklist to clear.",
          );
        }
      }),
    ),
  ),
);

export const checklistCommand = Command.make("checklist").pipe(
  Command.withDescription("View and update persistent checklists attached to threads."),
  Command.withSubcommands([
    showCommand,
    addCommand,
    makeCheckCommand("check", true),
    makeCheckCommand("uncheck", false),
    updateCommand,
    removeCommand,
    reorderCommand,
    titleCommand,
    setCommand,
    clearCommand,
  ]),
);
