import { randomUUID } from "../../lib/utils";
import {
  acceptMonitorChunk,
  clearAcceptedMonitorDraft,
  monitorDraftKey,
  monitorLifetimeKey,
  monitorThreadKey,
  sameMonitorLifetime,
  type MonitorChunkState,
} from "@t3tools/client-runtime/jones/thread-monitor";
import {
  DESKTOP_THREAD_MONITOR_PROTOCOL,
  decodeThreadMonitorFrame,
} from "@t3tools/contracts/jones/desktopThreadMonitor";
import type {
  ThreadMonitorAction,
  ThreadMonitorActionResult,
  ThreadMonitorDetail,
  ThreadMonitorDraft,
  ThreadMonitorEnvironment,
  ThreadMonitorGroup,
  ThreadMonitorLifetime,
  ThreadMonitorPeerIntent,
  ThreadMonitorPublisherFrame,
  ThreadMonitorRow,
  ThreadMonitorViewState,
} from "@t3tools/contracts/jones/desktopThreadMonitor";
import {
  countRows,
  emptyCounts,
  identityOf,
  readDraft,
  refOf,
  sameThread,
  type MonitorSelection,
  type MonitorActionIdentity,
} from "./store";

import { clearedMonitorViewState } from "./viewState";

export class MonitorPeerStore {
  generation: string | null = null;
  revision = 0;
  viewRevision = -1;
  environments = new Map<string, ThreadMonitorEnvironment>();
  rows = new Map<string, ThreadMonitorRow>();
  readonly retainedRows = new Map<string, ThreadMonitorRow>();
  drafts = new Map<string, ThreadMonitorDraft>();
  results = new Map<string, ThreadMonitorActionResult>();
  actions = new Map<string, MonitorActionIdentity>();
  counts = emptyCounts();
  countsReady = false;
  selection: MonitorSelection | null = null;
  detail: ThreadMonitorDetail | null = null;
  error: string | null = null;
  viewState: ThreadMonitorViewState | null = null;
  viewStateApplyVersion = 0;
  authoritativeViewState: ThreadMonitorViewState | null = null;
  expanded = false;
  collapsed: ThreadMonitorViewState["collapsed"] = {
    needsYou: false,
    working: false,
    waiting: false,
    done: false,
  };
  quick: string | null = null;
  private initialGroupEdits: Set<ThreadMonitorGroup> | null = new Set();
  private replayDetail: ThreadMonitorDetail | null = null;
  private deferredViewState: ThreadMonitorViewState | null = null;
  // Revisions belong to the publisher generation, even when an editor can't be mounted.
  private viewStateRevision = 0;
  private retired = new Set<string>();
  private dismissed = new Map<string, ThreadMonitorLifetime>();
  private assembly: MonitorChunkState | null = null;
  private requestedRestoreIdentityReplay = false;
  private listeners = new Set<() => void>();
  private snapshot: ReturnType<MonitorPeerStore["readSnapshot"]> | null = null;
  constructor(readonly dispatch: (intent: ThreadMonitorPeerIntent) => Promise<void>) {}
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  getRevision = () => this.revision;
  private readSnapshot() {
    // Keep correlated outcomes through a temporary absence, but expose them only
    // when the same lifetime is present in a complete view.
    const results = new Map<string, ThreadMonitorActionResult>();
    for (const [id, result] of this.results) if (this.live(result)) results.set(id, result);
    return {
      rows: new Map(this.rows),
      retainedRows: new Map(this.retainedRows),
      environments: new Map(this.environments),
      drafts: new Map(this.drafts),
      results,
      actions: new Map(this.actions),
      counts: this.counts,
      countsReady: this.countsReady,
      selection: this.selection,
      detail: this.detail,
      error: this.error,
      expanded: this.expanded,
      collapsed: this.collapsed,
      quick: this.quick,
      authoritativeViewState: this.authoritativeViewState,
    };
  }
  getSnapshot = () => (this.snapshot ??= this.readSnapshot());
  changed() {
    for (const [key, row] of this.rows) this.retainedRows.set(key, row);
    const selectionKey = this.selection ? monitorThreadKey(this.selection) : null;
    const resultKeys = new Set([...this.results.values()].map(monitorThreadKey));
    for (const [key, row] of this.retainedRows)
      if (
        !this.live(row) ||
        (!this.rows.has(key) && key !== this.quick && key !== selectionKey && !resultKeys.has(key))
      )
        this.retainedRows.delete(key);
    if (this.quick !== null && !this.retainedRows.has(this.quick)) this.quick = null;
    this.revision++;
    this.snapshot = this.readSnapshot();
    for (const listener of this.listeners) listener();
  }
  setQuick(key: string | null) {
    if (key === this.quick) return;
    const row = key === null ? null : this.retainedRows.get(key);
    if (key !== null && (!row || !this.live(row))) return;
    this.quick = key;
    this.changed();
  }
  toggleGroup(group: ThreadMonitorGroup) {
    this.initialGroupEdits?.add(group);
    this.collapsed = { ...this.collapsed, [group]: !this.collapsed[group] };
    this.changed();
  }
  private publishExpanded() {
    void this.dispatch({ type: "setExpanded", expanded: this.expanded }).catch(() => {
      this.error = "The native monitor window is unavailable";
      this.changed();
    });
  }
  setExpanded(expanded: boolean) {
    if (expanded === this.expanded) return;
    this.expanded = expanded;
    this.publishExpanded();
    this.changed();
  }
  get listScrollState() {
    return (this.deferredViewState ?? this.viewState)?.list;
  }
  private saveViewState(state: ThreadMonitorViewState, deferred: boolean) {
    this.deferredViewState = deferred ? state : null;
    this.viewState = deferred ? null : state;
  }
  // An optimistic editor capture may be rejected by the publisher. Keep explicit
  // group edits until replay or an echo confirms the initial presentation.
  private takeInitialGroups(state: ThreadMonitorViewState) {
    const edits = this.initialGroupEdits;
    this.initialGroupEdits = null;
    if (!edits?.size) return null;
    const collapsed = { ...state.collapsed };
    let changed = false;
    for (const group of edits) {
      if (collapsed[group] !== this.collapsed[group]) changed = true;
      collapsed[group] = this.collapsed[group];
    }
    return changed ? collapsed : null;
  }
  private restoreViewState(state: ThreadMonitorViewState, deferred: boolean) {
    this.viewStateRevision = state.revision;
    const collapsed = this.takeInitialGroups(state);
    if (collapsed) {
      this.publishViewState({ ...state, collapsed }, deferred);
    } else {
      this.saveViewState(state, deferred);
    }
    this.applyViewState();
    this.changed();
  }
  private applyViewState() {
    // A replacement peer can restore the list before its editor's machine returns.
    const state = this.deferredViewState
      ? { ...this.deferredViewState, editor: null }
      : this.viewState;
    this.authoritativeViewState = state;
    this.viewStateApplyVersion++;
    this.collapsed = state?.collapsed ?? {
      needsYou: false,
      working: false,
      waiting: false,
      done: false,
    };
    const editor = state?.editor;
    this.quick = editor?.quick && this.live(editor.ref) ? monitorThreadKey(editor.ref) : null;
    if (editor && this.live(editor.ref) && (editor.focused || !editor.quick)) {
      this.expanded = true;
      this.publishExpanded();
    }
  }
  // Disabling a saved machine removes its rows without retiring its lifetime.
  // Keep the last editor identity, but no editable row, until that lifetime returns.
  private suspendedEditor() {
    const editor = this.viewState?.editor;
    if (!editor || !this.accepts(editor.ref) || this.environments.has(editor.ref.environmentId))
      return null;
    // Back releases the selection and must still clear the publisher's retained editor.
    if (
      editor.quick ||
      (this.selection &&
        sameMonitorLifetime(this.selection, editor.ref) &&
        sameThread(this.selection, editor.ref))
    )
      return editor;
    return null;
  }
  accepts(ref: ThreadMonitorLifetime) {
    return (
      ref.publisherGeneration === this.generation && !this.retired.has(monitorLifetimeKey(ref))
    );
  }
  live(ref: ThreadMonitorLifetime) {
    const env = this.environments.get(ref.environmentId);
    return this.accepts(ref) && env?.environmentEpoch === ref.environmentEpoch;
  }
  receive(frame: ThreadMonitorPublisherFrame) {
    if (frame.type === "reset") {
      if (this.generation === frame.publisherGeneration) return;
      this.generation = frame.publisherGeneration;
      this.environments.clear();
      this.rows.clear();
      this.retainedRows.clear();
      this.drafts.clear();
      this.results.clear();
      this.dismissed.clear();
      this.actions.clear();
      this.retired.clear();
      this.assembly = null;
      this.requestedRestoreIdentityReplay = false;
      this.initialGroupEdits = new Set();
      this.deferredViewState = null;
      this.selection = null;
      this.detail = null;
      this.counts = emptyCounts();
      this.countsReady = false;
      this.viewRevision = -1;
      this.error = null;
      this.viewState = null;
      this.viewStateRevision = 0;
      this.applyViewState();
      this.replayDetail = null;
      this.changed();
      return;
    }
    if (frame.type === "invalidateEnvironment") {
      if (frame.publisherGeneration !== this.generation) return;
      const retiredKey = monitorLifetimeKey(frame);
      if (this.retired.has(retiredKey)) return;
      this.retired.add(retiredKey);
      this.viewStateRevision++;
      this.assembly = null;
      const previous = this.deferredViewState ?? this.viewState;
      if (previous) {
        const cleared = clearedMonitorViewState(previous, frame);
        this.saveViewState(cleared, this.deferredViewState !== null && cleared.editor !== null);
        this.applyViewState();
      }
      this.replayDetail = null;
      const environment = this.environments.get(frame.environmentId);
      if (environment?.environmentEpoch === frame.environmentEpoch)
        this.environments.delete(frame.environmentId);
      for (const entries of [this.rows, this.drafts, this.results, this.actions, this.dismissed]) {
        for (const [key, entry] of entries)
          if (sameMonitorLifetime(entry, frame)) entries.delete(key);
      }
      if (this.selection && sameMonitorLifetime(this.selection, frame)) {
        this.selection = null;
        this.detail = null;
      }
      this.countsReady = false;
      this.counts = countRows(this.rows.values());
      this.error = null;
      this.changed();
      return;
    }
    if (frame.type === "theme") return;
    if (frame.type === "viewState") {
      const state = frame.state;
      const previous = this.deferredViewState ?? this.viewState;
      const deferred = this.deferredViewState?.editor;
      // The replay or the echo of a newer local list edit can finish restoring
      // this exact editor at the same revision. Older frames cannot undo edits.
      const restoring =
        deferred &&
        state.editor &&
        this.live(deferred.ref) &&
        sameMonitorLifetime(deferred.ref, state.editor.ref) &&
        sameThread(deferred.ref, state.editor.ref) &&
        deferred.quick === state.editor.quick;
      if (state.publisherGeneration !== this.generation || state.revision < this.viewStateRevision)
        return;
      if (!restoring && previous && state.revision === previous.revision) {
        // The first local editor capture can have the same revision as the
        // publisher's saved state. Reconcile the group flags without replacing
        // the locally active editor or replaying its focus.
        const collapsed = this.takeInitialGroups(state);
        if (collapsed) {
          this.collapsed = collapsed;
          this.publishViewState({ ...previous, collapsed }, false);
          this.changed();
        }
        return;
      }
      if (state.editor && !this.live(state.editor.ref)) {
        const ref = state.editor.ref;
        if (this.accepts(ref) && !this.environments.has(ref.environmentId)) {
          this.restoreViewState(state, true);
        }
        return;
      }
      const detail =
        state.editor &&
        !state.editor.quick &&
        this.replayDetail &&
        sameMonitorLifetime(this.replayDetail, state.editor.ref) &&
        sameThread(this.replayDetail, state.editor.ref)
          ? this.replayDetail
          : null;
      // A list-edit echo may precede the full replay. Keep the editor deferred
      // until that replay supplies its selection, even at the same revision.
      if (restoring && !deferred.quick && !detail) {
        if (state.revision > this.viewStateRevision) this.restoreViewState(state, true);
        return;
      }
      if (detail) {
        this.selection = { ...refOf(detail), selectionId: detail.selectionId };
        this.detail = detail;
      }
      this.replayDetail = null;
      this.restoreViewState(state, false);
      return;
    }
    if (frame.type === "view") {
      if (frame.publisherGeneration !== this.generation || frame.revision <= this.viewRevision)
        return;
      if (!frame.replace && frame.chunkIndex === 0 && frame.revision !== this.viewRevision + 1) {
        this.assembly = null;
        void this.dispatch({ type: "requestSnapshot" });
        return;
      }
      const next = acceptMonitorChunk(this.assembly, frame, (ref) => this.accepts(ref));
      if (next === null) {
        this.assembly = null;
        void this.dispatch({ type: "requestSnapshot" });
        return;
      }
      this.assembly = next;
      if (!next.complete) return;
      const environments = frame.replace
        ? new Map<string, ThreadMonitorEnvironment>()
        : new Map(this.environments);
      const rows = frame.replace ? new Map<string, ThreadMonitorRow>() : new Map(this.rows);
      for (const chunk of next.chunks)
        for (const env of chunk.environments) environments.set(env.environmentId, env);
      for (const chunk of next.chunks) {
        for (const row of chunk.upserts) {
          if (environments.get(row.environmentId)?.environmentEpoch !== row.environmentEpoch) {
            this.assembly = null;
            void this.dispatch({ type: "requestSnapshot" });
            return;
          }
          rows.set(monitorThreadKey(row), row);
        }
        for (const ref of chunk.removed) rows.delete(monitorThreadKey(ref));
      }
      const suspended = this.suspendedEditor();
      const deferred = this.deferredViewState?.editor?.ref;
      const missingEditor = deferred && !this.live(deferred) ? deferred : null;
      const missingSelection = this.selection && !this.live(this.selection) ? this.selection : null;
      this.environments = environments;
      this.rows = rows;
      if (this.selection && !this.live(this.selection)) this.detail = null;
      if (
        suspended?.quick &&
        !this.selection &&
        this.quick === null &&
        this.live(suspended.ref) &&
        rows.has(monitorThreadKey(suspended.ref))
      ) {
        // Restore the draft without stealing focus or reverting other local UI changes.
        this.quick = monitorThreadKey(suspended.ref);
      }
      this.counts = frame.counts;
      this.countsReady = true;
      this.viewRevision = frame.revision;
      this.error = null;
      this.assembly = null;
      // Resumed detail can arrive ahead of this membership update. Replay once
      // on the transition back to live, including for a peer recreated while disabled.
      if (deferred && environments.has(deferred.environmentId) && !this.live(deferred))
        this.deferredViewState = null;
      const needsReplay =
        (missingEditor && this.live(missingEditor)) ||
        (missingSelection && this.live(missingSelection));
      this.changed();
      if (!this.requestedRestoreIdentityReplay) {
        this.requestedRestoreIdentityReplay = true;
        // Older brokers reject this optional request; their ordinary ready replay remains usable.
        void this.dispatch({
          type: "requestSnapshot",
          restoreIdentityReplay: { publisherGeneration: frame.publisherGeneration },
        }).catch(() => undefined);
      } else if (needsReplay) {
        void this.dispatch({ type: "requestSnapshot" }).catch(() => undefined);
      }
      return;
    }
    if (frame.type === "draft") {
      const key = monitorDraftKey(frame.draft, frame.draft.requestId);
      const previous = this.drafts.get(key);
      // A recreated peer may only know the result, not which draft was sent.
      // Keep authoritative updates to an existing mirror through temporary absence.
      if (
        !this.live(frame.draft) &&
        (!previous ||
          !this.accepts(frame.draft) ||
          this.environments.has(frame.draft.environmentId) ||
          !sameMonitorLifetime(previous, frame.draft))
      )
        return;
      if (frame.draft.revision > (previous?.revision ?? -1)) {
        this.drafts.set(key, frame.draft);
        this.changed();
      }
      return;
    }
    if (frame.type === "detail") {
      const selection = this.selection;
      if (this.live(frame.detail) && selection === null) {
        if (
          !this.replayDetail ||
          this.replayDetail.selectionId !== frame.detail.selectionId ||
          frame.detail.revision > this.replayDetail.revision
        )
          this.replayDetail = frame.detail;
        return;
      }
      if (
        !selection ||
        !this.live(frame.detail) ||
        frame.detail.selectionId !== selection.selectionId ||
        !sameThread(selection, frame.detail) ||
        selection.environmentEpoch !== frame.detail.environmentEpoch ||
        (this.detail && frame.detail.revision <= this.detail.revision)
      )
        return;
      this.detail = frame.detail;
      this.changed();
      return;
    }
    if (frame.type === "actionResult" && this.accepts(frame)) {
      if (this.dismissed.has(frame.actionId)) return;
      const prior = this.results.get(frame.actionId);
      // The broker can time out a pending command while the list is hidden.
      // Only advance a known operation while its machine is absent.
      if (!this.live(frame) && (!prior || this.environments.has(frame.environmentId))) return;
      if (
        prior &&
        (prior.commandId !== frame.commandId ||
          !sameThread(prior, frame) ||
          prior.environmentEpoch !== frame.environmentEpoch)
      )
        return;
      const identity = this.actions.get(frame.actionId);
      if (
        identity &&
        (identity.commandId !== frame.commandId ||
          !sameMonitorLifetime(identity, frame) ||
          identity.threadId !== frame.threadId ||
          (frame.restoreIdentity !== undefined &&
            (identity.type !== "restore" ||
              (identity.settleCommandId !== undefined &&
                identity.settleCommandId !== frame.restoreIdentity.settleCommandId))))
      )
        return;
      if (frame.restoreIdentity)
        this.actions.set(frame.actionId, {
          ...refOf(frame),
          type: frame.restoreIdentity.type,
          actionId: frame.actionId,
          commandId: frame.commandId,
          settleCommandId: frame.restoreIdentity.settleCommandId,
        });
      if (
        prior?.status === "accepted" ||
        prior?.status === "rejected" ||
        prior?.status === "unavailable" ||
        (prior?.status === "unknown" && frame.status === "pending")
      ) {
        if (frame.restoreIdentity) this.changed();
        return;
      }
      this.results.set(frame.actionId, frame);
      if (
        frame.status === "accepted" &&
        frame.submittedDraftRevision !== undefined &&
        (identity?.type === "send" || identity?.type === "respondToUserInput")
      ) {
        const key = monitorDraftKey(frame, identity.type === "send" ? null : identity.requestId);
        const draft = this.drafts.get(key);
        if (draft)
          this.drafts.set(key, clearAcceptedMonitorDraft(draft, frame.submittedDraftRevision));
      }
      this.changed();
    }
  }
  dismissResult(actionId: string) {
    const result = this.results.get(actionId);
    if (!result || result.status === "pending" || result.status === "unknown") return;
    this.dismissed.set(actionId, refOf(result));
    this.results.delete(actionId);
    this.changed();
  }
  updateViewState(capture: Omit<ThreadMonitorViewState, "revision">) {
    const previous = this.deferredViewState ?? this.viewState;
    if (
      capture.publisherGeneration !== this.generation ||
      // The first empty DOM capture can precede the publisher's ready replay.
      (capture.editor === null && !previous) ||
      (capture.editor !== null && !this.live(capture.editor.ref))
    )
      return;
    // A disabled editor has no DOM node. List changes on other machines still apply.
    const suspended =
      capture.editor === null ? (this.deferredViewState?.editor ?? this.suspendedEditor()) : null;
    const state =
      suspended && previous ? { ...capture, editor: suspended, detail: previous.detail } : capture;
    if (
      previous &&
      JSON.stringify({ ...previous, revision: 0 }) === JSON.stringify({ ...state, revision: 0 })
    )
      return;
    this.publishViewState(state, capture.editor === null && this.deferredViewState !== null);
    this.changed();
  }
  private publishViewState(state: Omit<ThreadMonitorViewState, "revision">, deferred: boolean) {
    this.viewStateRevision++;
    const next = { ...state, revision: this.viewStateRevision };
    this.saveViewState(next, deferred);
    void this.dispatch({ type: "setViewState", state: next }).catch(() => {
      this.error = "View state synchronization is unavailable";
      this.changed();
    });
  }
  draft(ref: ThreadMonitorRow, requestId: ThreadMonitorDraft["requestId"] = null) {
    return readDraft(this.drafts, ref, requestId);
  }
  edit(draft: ThreadMonitorDraft) {
    if (!this.live(draft)) return;
    this.drafts.set(monitorDraftKey(draft, draft.requestId), draft);
    this.changed();
    void this.dispatch({ type: "editDraft", draft }).catch(() => {
      this.error = "Draft synchronization is unavailable. Your local text is kept.";
      this.changed();
    });
  }
  select(row: ThreadMonitorRow) {
    if (!this.live(row)) return;
    this.release();
    this.selection = { ...refOf(row), selectionId: randomUUID() };
    this.detail = null;
    this.changed();
    void this.dispatch({ ...this.selection, type: "selectDetail" }).catch(() => {
      this.error = "Thread detail is unavailable";
      this.changed();
    });
  }
  release() {
    if (this.selection)
      void this.dispatch({ ...this.selection, type: "releaseDetail" }).catch(() => undefined);
    this.selection = null;
    this.detail = null;
    this.changed();
  }
  action(action: ThreadMonitorAction) {
    if (!this.live(action)) return;
    const report = (status: ThreadMonitorActionResult["status"], reason: string) => {
      this.results.set(action.actionId, {
        ...refOf(action),
        type: "actionResult",
        actionId: action.actionId,
        commandId: action.commandId,
        status,
        reason,
      });
      this.changed();
    };
    try {
      decodeThreadMonitorFrame({ schemaVersion: DESKTOP_THREAD_MONITOR_PROTOCOL, payload: action });
    } catch {
      report(
        "unavailable",
        "This action exceeds the monitor’s supported bounds. Your draft is kept; open the thread in Jones Code.",
      );
      return;
    }
    this.actions.set(action.actionId, identityOf(action));
    report("pending", "Awaiting command acceptance");
    void this.dispatch(action).catch(() => {
      this.receive({
        ...refOf(action),
        type: "actionResult",
        actionId: action.actionId,
        commandId: action.commandId,
        status: "unknown",
        reason: "Delivery is unknown. Reconcile this exact command; do not resend.",
      });
    });
  }
}
