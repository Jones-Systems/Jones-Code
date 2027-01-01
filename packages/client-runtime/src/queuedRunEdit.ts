import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
/**
 * A queued-message edit ends on save, cancel, or when its run leaves the queue.
 * The store owns one watcher per edit, so "run left the queue" is handled exactly
 * once, when the projection reports it, wherever the user is in the app. It also
 * owns the edit's save, because a save outlives the view that started it.
 */
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type {
  ComposerContextRecord,
  OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type * as DateTime from "effect/DateTime";
import * as Equal from "effect/Equal";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

export interface QueuedRunStatus {
  readonly id: RunId;
  readonly status: string;
  readonly modelSelection?: ModelSelection;
}

/** The thread's runs, or null while they are unknown (detail not loaded yet). */
export type QueuedRunsAtom = Atom.Atom<ReadonlyArray<QueuedRunStatus> | null>;

interface ShellThreadPresence {
  readonly id: string;
  readonly deletedAt: unknown;
}

/**
 * The edited thread's runs. A deleted thread (shell `deletedAt` or detail status
 * `deleted`) reads as no runs, so its edit ends. Absence from the shell is not
 * deletion: archived threads are dropped there but keep an editable queue, so
 * everything else reads the detail's runs, unknown until it loads.
 */
export function makeQueuedRunsAtom(input: {
  readonly threadId: string;
  readonly snapshot: Atom.Atom<{ readonly threads: ReadonlyArray<ShellThreadPresence> } | null>;
  readonly detailStatus: Atom.Atom<string>;
  readonly runs: Atom.Atom<ReadonlyArray<QueuedRunStatus> | null>;
}): QueuedRunsAtom {
  return Atom.make((get) => {
    const shellThread = get(input.snapshot)?.threads.find(
      (candidate) => candidate.id === input.threadId,
    );
    if (shellThread !== undefined && shellThread.deletedAt !== null) return [];
    if (get(input.detailStatus) === "deleted") return [];
    return get(input.runs);
  });
}

/**
 * The draft of an edit whose message now has another account, or null to leave the draft alone.
 * An account picked in the edit stays. Otherwise the draft takes the message's account and keeps
 * any model or option the person changed.
 */
export function movedQueuedEditSelection(input: {
  readonly accountPicked: boolean | undefined;
  readonly original: ModelSelection | undefined;
  readonly drafted: ModelSelection | undefined;
  readonly current: ModelSelection | undefined;
}): ModelSelection | null {
  const { accountPicked, original, drafted, current } = input;
  if (accountPicked !== false || current === undefined || Equal.equals(original, current))
    return null;
  return drafted === undefined || Equal.equals(drafted, original)
    ? current
    : { ...drafted, instanceId: current.instanceId };
}

/** The message as the person saw it, so a save can prove that nobody changed it since. */
export interface QueuedEditBase {
  readonly text: string;
  readonly attachments: ReadonlyArray<{ readonly id?: string | undefined }>;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly updatedAt: DateTime.Utc;
}

const sameMessage = (left: QueuedEditBase, right: QueuedEditBase) =>
  left.text === right.text &&
  Equal.equals(left.context, right.context) &&
  left.attachments.length === right.attachments.length &&
  left.attachments.every((attachment, index) => attachment.id === right.attachments[index]?.id);

/**
 * The version a save is based on. A newer version was seen only when its content is the same and
 * the edit already took over its account and options. Any other newer version was not, and the
 * server refuses the save.
 */
export function queuedEditBasedOn(
  edit: {
    readonly base?: QueuedEditBase | undefined;
    readonly followsThreadSelection?: boolean | undefined;
    /** The message's selection as this edit last took it over. */
    readonly modelSelection?: ModelSelection | undefined;
  },
  current: {
    readonly message:
      | (QueuedEditBase & { readonly followsThreadSelection?: boolean | undefined })
      | undefined;
    readonly modelSelection: ModelSelection | undefined;
  },
): DateTime.Utc | undefined {
  const { base } = edit;
  const { message } = current;
  if (base === undefined || message === undefined || !sameMessage(base, message))
    return base?.updatedAt;
  const follows = edit.followsThreadSelection === true;
  return follows === (message.followsThreadSelection === true) &&
    (follows || Equal.equals(edit.modelSelection, current.modelSelection))
    ? message.updatedAt
    : base.updatedAt;
}

/**
 * What happens to an open edit when its run leaves the queue: an unchanged
 * edit just closes; a changed one moves into the thread's own draft when that
 * draft is empty, and is dropped otherwise so it never overwrites the user's
 * other work.
 */
export function resolveQueuedEditExit(input: {
  readonly editChanged: boolean;
  readonly threadDraftEmpty: boolean;
}): "kept" | "discarded" | "clean" {
  if (!input.editChanged) return "clean";
  return input.threadDraftEmpty ? "kept" : "discarded";
}

/**
 * The model an edited queued message is pinned to: the pick made while editing, else its own.
 * Undefined while it follows the thread, so saving other changes leaves it following.
 */
export function pinnedQueuedEditModel(edit: {
  readonly modelSelection: ModelSelection;
  readonly followsThreadSelection: boolean;
  readonly pickedModel?: ModelSelection;
}): ModelSelection | undefined {
  return edit.pickedModel ?? (edit.followsThreadSelection ? undefined : edit.modelSelection);
}

/**
 * Why a queued message can't be opened in the composer now, or null when it can. An open
 * question takes the composer over, so an edit could be sent before it is seen. Another
 * message's open edit would lose what was typed.
 */
export function queuedRunEditBlockedReason(
  input: {
    readonly openQuestionCount: number;
    readonly otherEditOpen?: boolean;
  },
  resolve: M = mSource,
): string | null {
  if (input.openQuestionCount > 0)
    return resolve(msg("Answer the question to edit queued messages"));
  return input.otherEditOpen === true
    ? resolve(msg("Save or cancel the current edit to edit another message"))
    : null;
}

/** The records a save sends, where an annotation no longer names a screenshot the edit removed. */
export function withoutRemovedScreenshots(
  records: ReadonlyArray<ComposerContextRecord>,
): ReadonlyArray<ComposerContextRecord> {
  const contextIds = new Set(records.map((record) => record.contextId));
  return records.map((record) => {
    if (
      record.kind !== "preview-annotation" ||
      !("screenshotContextId" in record) ||
      record.screenshotContextId === undefined ||
      contextIds.has(record.screenshotContextId)
    ) {
      return record;
    }
    const { screenshotContextId: _removed, ...annotation } = record;
    return annotation;
  });
}

interface ExitWatch<E> {
  readonly runs: QueuedRunsAtom;
  readonly runId: RunId;
  readonly onRunLeftQueue: (threadKey: string, edit: E) => void;
  /** Receives the run when the edit begins and whenever the thread's runs change while it waits. */
  readonly onRunQueued?: (threadKey: string, edit: E, run: QueuedRunStatus) => void;
  cancel: (() => void) | null;
}

/**
 * Settles a save from `startSave`. False, changing nothing, when the edit was
 * ended or begun again meanwhile. Success ends the edit; failure resumes its
 * exit watch and returns whether the edit survived it.
 */
export type FinishQueuedRunEditSave = (succeeded: boolean) => boolean;

export function makeQueuedRunEditStore<E extends { readonly runId: RunId }>(options: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly label: string;
}) {
  const { registry } = options;
  const atom = Atom.make<Readonly<Record<string, E>>>({}).pipe(
    Atom.keepAlive,
    Atom.withLabel(options.label),
  );
  const savingAtom = Atom.make<Readonly<Record<string, true>>>({}).pipe(
    Atom.keepAlive,
    Atom.withLabel(`${options.label}-saving`),
  );
  // Each begin creates a new watch, so the watch is the edit's identity.
  const watches = new Map<string, ExitWatch<E>>();

  const isSaving = (threadKey: string) => threadKey in registry.get(savingAtom);

  const setSaving = (threadKey: string, saving: boolean) => {
    const current = registry.get(savingAtom);
    if (threadKey in current === saving) return;
    const next = { ...current };
    if (saving) next[threadKey] = true;
    else delete next[threadKey];
    registry.set(savingAtom, next);
  };

  const get = (threadKey: string | null): E | null =>
    threadKey === null ? null : (registry.get(atom)[threadKey] ?? null);

  const write = (threadKey: string, edit: E | null) => {
    const current = registry.get(atom);
    if (edit === null) {
      if (!(threadKey in current)) return;
      const next = { ...current };
      delete next[threadKey];
      registry.set(atom, next);
      return;
    }
    registry.set(atom, { ...current, [threadKey]: edit });
  };

  const unsubscribe = (watch: ExitWatch<E>) => {
    watch.cancel?.();
    watch.cancel = null;
  };

  const subscribe = (threadKey: string, watch: ExitWatch<E>) => {
    const check = (runs: ReadonlyArray<QueuedRunStatus> | null) => {
      if (watches.get(threadKey) !== watch || watch.cancel === null) return;
      if (runs === null) return;
      const edit = get(threadKey);
      const run = runs.find((run) => run.id === watch.runId && run.status === "queued");
      if (run !== undefined) {
        if (edit !== null) watch.onRunQueued?.(threadKey, edit, run);
        return;
      }
      unsubscribe(watch);
      watches.delete(threadKey);
      if (edit === null || edit.runId !== watch.runId) return;
      write(threadKey, null);
      watch.onRunLeftQueue(threadKey, edit);
    };
    watch.cancel = registry.subscribe(watch.runs, check);
    check(registry.get(watch.runs));
  };

  const stopWatch = (threadKey: string) => {
    const watch = watches.get(threadKey);
    if (watch === undefined) return;
    unsubscribe(watch);
    watches.delete(threadKey);
  };

  return {
    atom,
    /** Thread keys whose edit has a save in flight. */
    savingAtom,
    get,
    /**
     * Starts an edit, replacing any edit already open on the thread. Returns
     * false without changing state while a save is in flight. When the run
     * leaves the queue the edit is removed and `onRunLeftQueue` receives it; if
     * the run already left, that happens immediately.
     */
    begin(
      threadKey: string,
      edit: E,
      watch: {
        readonly runs: QueuedRunsAtom;
        readonly onRunLeftQueue: (threadKey: string, edit: E) => void;
        readonly onRunQueued?: (threadKey: string, edit: E, run: QueuedRunStatus) => void;
      },
    ): boolean {
      if (isSaving(threadKey)) return false;
      stopWatch(threadKey);
      write(threadKey, edit);
      const next: ExitWatch<E> = { ...watch, runId: edit.runId, cancel: null };
      watches.set(threadKey, next);
      subscribe(threadKey, next);
      return true;
    },
    update(threadKey: string, f: (edit: E) => E) {
      const edit = get(threadKey);
      if (edit !== null) write(threadKey, f(edit));
    },
    /** Ends the open edit, or returns false without changing state while a save is in flight. */
    end(threadKey: string): boolean {
      if (isSaving(threadKey)) return false;
      stopWatch(threadKey);
      write(threadKey, null);
      return true;
    },
    /**
     * Claims the open edit for a save, or returns null when there is no edit
     * or a save is in flight. The exit watch pauses so the save's result decides
     * the edit's fate. The claim outlives the edit: the server orders saves by
     * arrival, so an overlapping older save could overwrite a newer one.
     */
    startSave(threadKey: string): FinishQueuedRunEditSave | null {
      const watch = watches.get(threadKey);
      if (watch === undefined || isSaving(threadKey)) return null;
      setSaving(threadKey, true);
      unsubscribe(watch);
      let settled = false;
      return (succeeded) => {
        if (settled) return false;
        settled = true;
        setSaving(threadKey, false);
        if (watches.get(threadKey) !== watch) return false;
        if (succeeded) {
          stopWatch(threadKey);
          write(threadKey, null);
          return true;
        }
        subscribe(threadKey, watch);
        return watches.get(threadKey) === watch;
      };
    },
  };
}
