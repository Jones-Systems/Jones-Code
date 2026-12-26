import { randomUUID } from "../../lib/utils";
import * as Equal from "effect/Equal";
import type {
  EnvironmentId,
  MessageId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  THREAD_MONITOR_LIMITS,
  type DesktopThreadMonitorMainBridge,
  type ThreadMonitorAction,
  type ThreadMonitorActionResult,
  type ThreadMonitorDetail,
  type ThreadMonitorDraft,
  type ThreadMonitorEnvironment,
  type ThreadMonitorGroup,
  type ThreadMonitorLifetime,
  type ThreadMonitorRef,
  type ThreadMonitorRow,
  type ThreadMonitorCounts,
  type ThreadMonitorViewState,
} from "@t3tools/contracts/jones/desktopThreadMonitor";
import {
  MonitorActionLedger,
  MonitorLifetimeFence,
  clearAcceptedMonitorDraft,
  monitorDraftKey,
  monitorThreadKey,
  sameMonitorLifetime,
} from "@t3tools/client-runtime/jones/thread-monitor";

import { clearedMonitorViewState, emptyMonitorViewState } from "./viewState";

export const GROUPS = ["needsYou", "working", "waiting", "done"] as const;
const INITIAL_CAPS = { needsYou: 3, working: 2, waiting: 1, done: 1 } as const;
export const emptyCounts = () => ({
  needsYou: 0,
  working: 0,
  waiting: 0,
  done: 0,
});
export const refOf = (ref: ThreadMonitorRef): ThreadMonitorRef => ({
  publisherGeneration: ref.publisherGeneration,
  environmentId: ref.environmentId,
  environmentEpoch: ref.environmentEpoch,
  threadId: ref.threadId,
});

type MonitorThread = Pick<ThreadMonitorRef, "environmentId" | "threadId">;
export function sameThread(a: MonitorThread | null, b: MonitorThread): boolean {
  return a !== null && a.environmentId === b.environmentId && a.threadId === b.threadId;
}

export type MonitorSelection = ThreadMonitorRef & { readonly selectionId: string };
export type MonitorActionIdentity = Pick<
  ThreadMonitorAction,
  keyof ThreadMonitorRef | "type" | "actionId" | "commandId"
> & {
  readonly messageId?: MessageId;
  readonly draftRevision?: number;
  readonly settleCommandId?: ThreadMonitorAction["commandId"];
  readonly requestId?: ThreadMonitorDraft["requestId"];
};

export function identityOf(action: ThreadMonitorAction): MonitorActionIdentity {
  return {
    ...refOf(action),
    type: action.type,
    actionId: action.actionId,
    commandId: action.commandId,
    ...("messageId" in action && action.messageId !== undefined
      ? { messageId: action.messageId }
      : {}),
    ...("requestId" in action ? { requestId: action.requestId } : {}),
    ...("draftRevision" in action && action.draftRevision !== undefined
      ? { draftRevision: action.draftRevision }
      : {}),
    ...(action.type === "restore" ? { settleCommandId: action.settleCommandId } : {}),
  };
}

export function readDraft(
  drafts: ReadonlyMap<string, ThreadMonitorDraft>,
  ref: ThreadMonitorRef,
  requestId: ThreadMonitorDraft["requestId"],
): ThreadMonitorDraft {
  return (
    drafts.get(monitorDraftKey(ref, requestId)) ?? {
      ...refOf(ref),
      revision: 0,
      kind: requestId === null ? "reply" : "decision",
      requestId,
      text: "",
      answers: {},
    }
  );
}

export function countRows(rows: Iterable<ThreadMonitorRow>): ThreadMonitorCounts {
  const counts = emptyCounts();
  for (const row of rows) counts[row.group]++;
  return counts;
}

export class MonitorStore {
  readonly fence: MonitorLifetimeFence;
  readonly actionLedger = new MonitorActionLedger();
  readonly drafts = new Map<string, ThreadMonitorDraft>();
  readonly results = new Map<string, ThreadMonitorActionResult>();
  readonly identities = new Map<string, MonitorActionIdentity>();
  readonly caps: Record<ThreadMonitorGroup, number> = { ...INITIAL_CAPS };
  readonly materialized = new Set<string>();
  environments: ReadonlyArray<ThreadMonitorEnvironment> = [];
  rows: ReadonlyArray<ThreadMonitorRow> = [];
  counts = emptyCounts();
  selection: MonitorSelection | null = null;
  detail: ThreadMonitorDetail | null = null;
  viewState: ThreadMonitorViewState;
  private retainedEditorRow: ThreadMonitorRow | null = null;
  private detailRevision = 0;
  snapshotRevision = 0;
  actionRevision = 0;
  revision = 0;
  private listeners = new Set<() => void>();
  private invalidator: DesktopThreadMonitorMainBridge["invalidateEnvironment"] | null = null;
  private onInvalidated: (() => void) | undefined;
  private detailRelease: (() => void) | null = null;
  private catalogIds: ReadonlySet<EnvironmentId> | undefined;
  private retiredAwaitingCatalog = new Set<EnvironmentId>();
  private clearedRevisions = new Map<string, number>();
  private pendingDecisionRequests = new Map<string, ReadonlySet<RuntimeRequestId>>();
  private invalidations = new Map<EnvironmentId, Promise<void>>();
  constructor(generation: string) {
    this.fence = new MonitorLifetimeFence(generation);
    this.viewState = emptyMonitorViewState(generation);
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  getRevision = () => this.revision;
  changed() {
    this.revision++;
    for (const listener of this.listeners) listener();
  }
  nextDetailRevision() {
    return ++this.detailRevision;
  }
  editViewState(state: ThreadMonitorViewState): boolean {
    if (
      state.publisherGeneration !== this.fence.publisherGeneration ||
      state.revision <= this.viewState.revision ||
      (state.editor !== null &&
        (!this.fence.accepts(state.editor.ref) || !this.hasThread(state.editor.ref)))
    )
      return false;
    const anchors = (value: ThreadMonitorViewState["list"]) => ({
      ...value,
      anchors: value.anchors.filter((anchor) => {
        if (/^section:(needsYou|working|waiting|done)$/.test(anchor.key)) return true;
        if (anchor.key.startsWith("row:"))
          return this.rows.some(
            (row) => `row:${monitorThreadKey(row)}` === anchor.key && this.fence.accepts(row),
          );
        return this.detail?.entries.some((entry) => `message:${entry.id}` === anchor.key) === true;
      }),
    });
    this.viewState = { ...state, list: anchors(state.list), detail: anchors(state.detail) };
    const editor = state.editor?.ref;
    const retained = this.retainedEditorRow;
    this.retainedEditorRow = editor
      ? (this.rows.find((row) => sameThread(row, editor)) ??
        (sameThread(retained, editor) ? retained : null))
      : null;
    // Closing the editor can remove an expired Done row without a shell update.
    if (
      retained &&
      !sameThread(this.retainedEditorRow, retained) &&
      !this.rows.some((row) => sameThread(row, retained))
    )
      this.snapshotRevision++;
    this.changed();
    return true;
  }
  bindInvalidator(
    invalidator: DesktopThreadMonitorMainBridge["invalidateEnvironment"] | null,
    onInvalidated?: () => void,
  ) {
    this.invalidator = invalidator;
    this.onInvalidated = onInvalidated;
  }
  observeCatalog(ids: ReadonlySet<EnvironmentId>) {
    this.catalogIds = ids;
    for (const id of this.retiredAwaitingCatalog)
      if (!ids.has(id)) this.retiredAwaitingCatalog.delete(id);
  }
  register(environmentId: EnvironmentId): ThreadMonitorLifetime | null {
    if (this.retiredAwaitingCatalog.has(environmentId) || this.invalidations.has(environmentId))
      return null;
    return this.fence.register(environmentId);
  }
  setCohort(
    environments: ReadonlyArray<ThreadMonitorEnvironment>,
    rows: ReadonlyArray<ThreadMonitorRow>,
    counts: ThreadMonitorCounts,
  ) {
    const acceptedEnvironments = environments.filter((env) => this.fence.accepts(env));
    const enabled = new Set(acceptedEnvironments.map((env) => env.environmentId));
    const acceptedRows = rows.filter(
      (row) => enabled.has(row.environmentId) && this.fence.accepts(row),
    );
    const acceptedCounts = acceptedRows.length === rows.length ? counts : countRows(acceptedRows);
    if (
      Equal.equals(this.counts, acceptedCounts) &&
      Equal.equals(this.environments, acceptedEnvironments) &&
      Equal.equals(this.rows, acceptedRows)
    )
      return;
    this.environments = acceptedEnvironments;
    const editor = this.viewState.editor?.ref;
    this.rows = acceptedRows;
    const current = editor && this.rows.find((row) => sameThread(row, editor));
    if (current) this.retainedEditorRow = current;
    const retained = this.retainedEditorRow;
    if (retained && !current && enabled.has(retained.environmentId)) {
      const completed = retained.completedAt === null ? NaN : Date.parse(retained.completedAt);
      if (
        retained.group !== "done" ||
        !Number.isFinite(completed) ||
        Date.now() - completed < THREAD_MONITOR_LIMITS.doneWindowMs
      )
        this.retainedEditorRow = null;
    }
    this.counts = acceptedCounts;
    this.snapshotRevision++;
    this.changed();
  }
  visibleRows(): ReadonlyArray<ThreadMonitorRow> {
    const remaining = { ...this.caps };
    for (const row of this.rows) {
      if (remaining[row.group] > 0) {
        this.materialized.add(monitorThreadKey(row));
        remaining[row.group]--;
      }
    }
    const result = this.rows.filter((row) => this.materialized.has(monitorThreadKey(row)));
    const retained = this.retainedEditorRow;
    if (
      retained &&
      this.viewState.editor &&
      sameThread(retained, this.viewState.editor.ref) &&
      this.fence.accepts(retained) &&
      this.environments.some((env) => sameMonitorLifetime(env, retained)) &&
      !result.some((row) => sameThread(row, retained))
    )
      result.push(retained);
    return result;
  }
  more(group: ThreadMonitorGroup) {
    this.caps[group] += 50;
    this.snapshotRevision++;
    this.changed();
  }
  pendingThreads(environmentId: EnvironmentId): ReadonlySet<ThreadId> {
    const pending = new Set<ThreadId>();
    for (const result of this.results.values()) {
      if (
        result.environmentId === environmentId &&
        (result.status === "pending" || result.status === "unknown")
      )
        pending.add(result.threadId);
    }
    return pending;
  }
  draft(
    ref: ThreadMonitorRef,
    requestId: ThreadMonitorDraft["requestId"] = null,
  ): ThreadMonitorDraft {
    return readDraft(this.drafts, ref, requestId);
  }
  edit(draft: ThreadMonitorDraft): boolean {
    if (!this.fence.accepts(draft) || !this.hasThread(draft)) return false;
    if ((draft.kind === "reply") !== (draft.requestId === null)) return false;
    const pending = this.pendingDecisionRequests.get(monitorThreadKey(draft));
    if (draft.requestId !== null && pending && !pending.has(draft.requestId)) return false;
    const key = monitorDraftKey(draft, draft.requestId);
    const revision = this.drafts.get(key)?.revision ?? 0;
    if (draft.revision < revision) return false;
    if (draft.revision === revision && this.clearedRevisions.get(key) !== revision - 1)
      return false;
    this.clearedRevisions.delete(key);
    this.drafts.set(key, draft);
    this.changed();
    return true;
  }
  hasThread(ref: ThreadMonitorRef) {
    if (sameThread(this.retainedEditorRow, ref) || sameThread(this.selection, ref)) return true;
    for (const draft of this.drafts.values()) if (sameThread(draft, ref)) return true;
    return this.rows.some((row) => sameThread(row, ref));
  }
  select(selection: MonitorSelection | null) {
    this.detailRelease?.();
    this.detailRelease = null;
    this.selection = selection;
    this.detail = null;
    this.changed();
  }
  bindDetailRelease(release: () => void) {
    this.detailRelease = release;
    return () => {
      if (this.detailRelease === release) this.detailRelease = null;
      release();
    };
  }
  setDetail(
    detail: ThreadMonitorDetail,
    authoritativePendingRequestIds?: ReadonlySet<RuntimeRequestId>,
  ) {
    if (
      !this.fence.accepts(detail) ||
      this.selection?.selectionId !== detail.selectionId ||
      !sameThread(this.selection, detail)
    )
      return;
    this.detail = detail;
    if (authoritativePendingRequestIds) {
      const threadKey = monitorThreadKey(detail);
      this.pendingDecisionRequests.set(threadKey, new Set(authoritativePendingRequestIds));
      for (const [key, draft] of this.drafts) {
        if (
          draft.requestId !== null &&
          monitorThreadKey(draft) === threadKey &&
          !authoritativePendingRequestIds.has(draft.requestId)
        ) {
          this.drafts.delete(key);
          this.clearedRevisions.delete(key);
        }
      }
    }
    this.changed();
  }
  recordIdentity(action: ThreadMonitorAction) {
    this.identities.set(action.actionId, identityOf(action));
  }
  replayResults(restoreIdentityReplay = false): ThreadMonitorActionResult[] {
    return [...this.results.values()].map((result) => {
      const identity = this.identities.get(result.actionId);
      if (
        !restoreIdentityReplay ||
        !this.fence.accepts(result) ||
        identity?.type !== "restore" ||
        identity.settleCommandId === undefined ||
        identity.commandId !== result.commandId ||
        !sameMonitorLifetime(identity, result) ||
        identity.threadId !== result.threadId
      )
        return result;
      return {
        ...result,
        restoreIdentity: { type: "restore", settleCommandId: identity.settleCommandId },
      };
    });
  }
  result(result: ThreadMonitorActionResult): ThreadMonitorDraft | null {
    if (!this.fence.accepts(result)) return null;
    const identity = this.identities.get(result.actionId);
    if (identity && (identity.commandId !== result.commandId || !sameThread(identity, result)))
      return null;
    this.results.set(result.actionId, result);
    this.actionRevision++;
    let cleared: ThreadMonitorDraft | null = null;
    if (result.status === "accepted" && result.submittedDraftRevision !== undefined && identity) {
      const key = monitorDraftKey(
        result,
        identity.type === "respondToUserInput" ? (identity.requestId ?? null) : null,
      );
      const current = this.drafts.get(key);
      if (current) {
        const next = clearAcceptedMonitorDraft(current, result.submittedDraftRevision);
        if (next !== current) {
          this.drafts.set(key, next);
          this.clearedRevisions.set(key, result.submittedDraftRevision);
          cleared = next;
        }
      }
    }
    this.changed();
    return cleared;
  }
  retire(environmentId: EnvironmentId): Promise<void> {
    const running = this.invalidations.get(environmentId);
    if (running) return running;
    const lifetime = this.fence.retire(environmentId);
    if (!lifetime) return Promise.resolve();
    this.retiredAwaitingCatalog.add(environmentId);
    this.viewState = clearedMonitorViewState(this.viewState, lifetime);
    if (this.retainedEditorRow?.environmentId === environmentId) this.retainedEditorRow = null;
    this.environments = this.environments.filter((env) => env.environmentId !== environmentId);
    this.rows = this.rows.filter((row) => row.environmentId !== environmentId);
    this.counts = countRows(this.rows);
    for (const [key, draft] of this.drafts)
      if (draft.environmentId === environmentId) {
        this.drafts.delete(key);
        this.clearedRevisions.delete(key);
      }
    for (const [key, result] of this.results)
      if (result.environmentId === environmentId) this.results.delete(key);
    for (const [key, identity] of this.identities)
      if (identity.environmentId === environmentId) this.identities.delete(key);
    for (const key of this.pendingDecisionRequests.keys())
      if ((JSON.parse(key) as string[])[0] === environmentId)
        this.pendingDecisionRequests.delete(key);
    for (const key of this.materialized)
      if ((JSON.parse(key) as string[])[0] === environmentId) this.materialized.delete(key);
    if (this.selection?.environmentId === environmentId) this.select(null);
    this.snapshotRevision++;
    this.changed();
    const frame = { ...lifetime, type: "invalidateEnvironment" as const, requestId: randomUUID() };
    const invalidate = this.invalidator;
    const operation = (async () => {
      if (!invalidate) return;
      const ack = await invalidate(frame);
      if (ack.requestId !== frame.requestId || !sameMonitorLifetime(ack, frame))
        throw new Error("Monitor invalidation was not acknowledged for the retired lifetime");
    })();
    this.invalidations.set(environmentId, operation);
    // Registry removal can reach the catalog before owned-data cleanup starts.
    // The native acknowledgment is a separate barrier in either ordering.
    if (this.catalogIds?.has(environmentId) === false)
      this.retiredAwaitingCatalog.delete(environmentId);
    void operation.then(
      () => {
        this.invalidations.delete(environmentId);
        // A re-add while awaiting the ack already computed inputs without this ID.
        if (!this.retiredAwaitingCatalog.has(environmentId) && this.catalogIds?.has(environmentId))
          this.onInvalidated?.();
        this.changed();
      },
      () => {
        /* Keep registration fenced after failed native retirement. */
      },
    );
    return operation;
  }
}

export const monitorStore = new MonitorStore(randomUUID());
export const clearMonitorEnvironment = (environmentId: EnvironmentId) =>
  monitorStore.retire(environmentId);
