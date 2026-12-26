import { useEffect, useRef, useSyncExternalStore } from "react";
import { monitorDraftKey } from "@t3tools/client-runtime/jones/thread-monitor";
import {
  seedUserInputDraftAnswers,
  derivePendingThreadRequests,
} from "@t3tools/client-runtime/state/thread-requests";
import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type {
  ThreadMonitorDetail,
  ThreadMonitorPublisherFrame,
  ThreadMonitorTheme,
} from "@t3tools/contracts/jones/desktopThreadMonitor";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import { pendingDecisionRequestIds } from "./pendingDecisionRequestIds";
import type { AppRouter } from "../../router";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentThreadDetails } from "../../state/threads";
import { monitorStore, refOf, sameThread } from "./store";
import { monitorCatalogAtom, monitorInputsAtom, monitorInputFor } from "./inputs";
import { createMonitorList, type MonitorList } from "./cohort";
import { MonitorActionController, monitorPlanUnavailableReason } from "./actions";
import { monitorSnapshot } from "./snapshots";
import { observeMonitorTheme } from "./theme";
import { readEnvironmentSupportsSettlementRestore } from "../settlementRestore/settlementRestore";
import { projectMonitorDetail } from "./detail";
import {
  readMonitorNativeState,
  setMonitorNativeState,
  subscribeMonitorNativeState,
} from "./nativeState";

export function MonitorController({ router }: { readonly router: AppRouter }) {
  return window.desktopBridge?.threadMonitor ? <NativeMonitorPublisher router={router} /> : null;
}

function observeMonitorList(checkDelivery: () => void) {
  const stopCatalog = appAtomRegistry.mount(monitorCatalogAtom);
  let project: ReturnType<typeof createMonitorList> | null = null;
  let previous: MonitorList | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopInputs: (() => void) | null = null;
  let visible = false;
  let actionRevision = monitorStore.actionRevision;

  const refresh = () => {
    const inputs = appAtomRegistry
      .get(monitorInputsAtom)
      .filter((input) => monitorStore.fence.accepts(input.environment))
      .map((input) => ({
        ...input,
        pendingActionThreadIds: monitorStore.pendingThreads(input.environment.environmentId),
        canRestore: readEnvironmentSupportsSettlementRestore(input.environment.environmentId),
      }));
    // A hidden peer can explicitly request replay without resuming its list subscription.
    const list = (project ?? createMonitorList())(inputs, Date.now());
    if (project && (timer === null || previous?.nextChange !== list.nextChange)) {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(
        () => {
          timer = null;
          recheck();
        },
        Math.max(1, Math.min(60_000, list.nextChange - Date.now())),
      );
    }
    if (list === previous) return;
    previous = project ? list : null;
    monitorStore.setCohort(list.environments, list.rows, list.counts);
  };
  // Timer and focus refreshes can recover a missed delivery even when the
  // projection didn't change. Streaming inputs alone must not drive retries.
  const recheck = () => {
    refresh();
    if (visible) checkDelivery();
  };
  const stop = () => {
    stopInputs?.();
    stopInputs = null;
    project = null;
    previous = null;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    document.removeEventListener("visibilitychange", recheck);
    window.removeEventListener("focus", recheck);
    window.removeEventListener("pageshow", recheck);
  };
  const sync = () => {
    const wasVisible = visible;
    visible = readMonitorNativeState()?.visible === true;
    const revealed = visible && !wasVisible;
    const actionsChanged = actionRevision !== monitorStore.actionRevision;
    actionRevision = monitorStore.actionRevision;
    // Observe Working -> Done before expiry even if the editor is hidden for hours.
    if (!visible && !monitorStore.viewState.editor) {
      if (stopInputs) stop();
      return;
    }
    if (!stopInputs) {
      project = createMonitorList();
      stopInputs = appAtomRegistry.subscribe(monitorInputsAtom, refresh);
      document.addEventListener("visibilitychange", recheck);
      window.addEventListener("focus", recheck);
      window.addEventListener("pageshow", recheck);
      refresh();
    } else if (revealed || actionsChanged) refresh();
    if (revealed) checkDelivery();
  };
  const stopVisibility = subscribeMonitorNativeState(sync);
  const stopStore = monitorStore.subscribe(sync);
  sync();
  return {
    refresh,
    invalidate() {
      if (project) project = createMonitorList();
      previous = null;
    },
    dispose() {
      stopVisibility();
      stopStore();
      stopCatalog();
      stop();
    },
  };
}

const DETAIL_STREAM_COALESCE_MS = 75;

function sameDetailContent(left: ThreadMonitorDetail, right: ThreadMonitorDetail): boolean {
  return (
    left.publisherGeneration === right.publisherGeneration &&
    left.environmentId === right.environmentId &&
    left.environmentEpoch === right.environmentEpoch &&
    left.threadId === right.threadId &&
    left.selectionId === right.selectionId &&
    left.unavailableReason === right.unavailableReason &&
    Equal.equals(left.request, right.request) &&
    Equal.equals(left.plan, right.plan) &&
    Equal.equals(left.entries, right.entries)
  );
}

function sameRuntimeRequestIdSet(
  left: ReadonlySet<RuntimeRequestId> | undefined,
  right: ReadonlySet<RuntimeRequestId> | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.size !== right.size) return false;
  for (const id of left) {
    if (!right.has(id)) return false;
  }
  return true;
}

const readMonitorSelection = () => monitorStore.selection;
function NativeMonitorPublisher({ router }: { readonly router: AppRouter }) {
  const selection = useSyncExternalStore(monitorStore.subscribe, readMonitorSelection);
  const native = useSyncExternalStore(subscribeMonitorNativeState, readMonitorNativeState);
  const transport = useRef<((frame: ThreadMonitorPublisherFrame) => Promise<void>) | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the native bridge subscriptions and release them with this authenticated renderer.
  useEffect(() => {
    const bridge = window.desktopBridge!.threadMonitor!;
    let alive = true;
    let initialized = false;
    let queue = Promise.resolve();
    let displayRevision = 0;
    let invalidation = 0;
    let theme: ThreadMonitorTheme | null = null;
    let scheduled: ReturnType<typeof setTimeout> | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    const accepts = (frame: ThreadMonitorPublisherFrame) => {
      if (frame.type === "viewState")
        return (
          frame.state.revision === monitorStore.viewState.revision &&
          frame.state.publisherGeneration === monitorStore.fence.publisherGeneration &&
          (frame.state.editor === null || monitorStore.fence.accepts(frame.state.editor.ref))
        );
      if (frame.type === "draft") return monitorStore.fence.accepts(frame.draft);
      if (frame.type === "detail") return monitorStore.fence.accepts(frame.detail);
      if (frame.type === "actionResult") return monitorStore.fence.accepts(frame);
      if (frame.type === "view")
        return [...frame.environments, ...frame.upserts, ...frame.removed].every((ref) =>
          monitorStore.fence.accepts(ref),
        );
      return true;
    };
    const enqueue = (send: () => Promise<void>) => {
      const next = queue.then(send);
      queue = next.catch(() => undefined);
      return next;
    };
    const sendFrame = async (frame: ThreadMonitorPublisherFrame) => {
      if (alive && accepts(frame)) await bridge.publish(frame);
    };
    const publish = (frame: ThreadMonitorPublisherFrame) => enqueue(() => sendFrame(frame));
    transport.current = publish;
    const readView = () => ({
      environments: monitorStore.environments,
      rows: monitorStore.visibleRows(),
      counts: monitorStore.counts,
    });
    let delivered: { revision: number; view: ReturnType<typeof readView> } | null = null;
    // Compare inside the queue: the preceding view may still be in flight or fail.
    const sendView = async (replay: boolean) => {
      const beforeSend = invalidation;
      const revision = monitorStore.snapshotRevision;
      if (!replay && delivered?.revision === revision) return;
      const view = readView();
      // A row below a group's cap may have changed without changing any visible data.
      if (!replay && delivered && Equal.equals(view, delivered.view)) {
        delivered.revision = revision;
        return;
      }
      displayRevision = displayRevision + 1;
      const frames = monitorSnapshot({
        publisherGeneration: monitorStore.fence.publisherGeneration,
        revision: displayRevision,
        ...view,
      });
      // A rejected IPC call may already have reached the peer. Require a complete replacement.
      delivered = null;
      for (const frame of frames) {
        if (!alive || !accepts(frame)) return;
        await bridge.publish(frame);
      }
      // Retirement also clears peer counts when this view already omitted the machine.
      if (
        alive &&
        beforeSend === invalidation &&
        view.environments.every((env) => monitorStore.fence.accepts(env))
      )
        delivered = { revision, view };
    };
    const sendVisibleView = async () => {
      if (alive && readMonitorNativeState()?.visible) await sendView(false);
    };
    const retryViewOnce = () => {
      if (!alive || scheduled !== null || !readMonitorNativeState()?.visible) return;
      retry = setTimeout(() => {
        retry = null;
        void enqueue(sendVisibleView);
      }, 250);
    };
    const scheduleView = () => {
      if (!alive || !initialized || !readMonitorNativeState()?.visible || scheduled !== null)
        return;
      // A newer update supersedes the one pending retry. Only retry list replacements.
      if (retry !== null) clearTimeout(retry);
      retry = null;
      scheduled = setTimeout(() => {
        void enqueue(() => {
          scheduled = null;
          return sendVisibleView();
        }).catch(retryViewOnce);
      }, 16);
    };
    const list = observeMonitorList(() => {
      if (retry === null && delivered?.revision !== monitorStore.snapshotRevision) scheduleView();
    });
    const fullReplay = async (restoreIdentityReplay = false) => {
      const replay = async () => {
        if (!alive || !initialized) return;
        list.refresh();
        const frames: ThreadMonitorPublisherFrame[] = [];
        if (theme)
          frames.push({
            type: "theme",
            publisherGeneration: monitorStore.fence.publisherGeneration,
            theme,
          });
        for (const draft of monitorStore.drafts.values()) frames.push({ type: "draft", draft });
        if (monitorStore.detail) frames.push({ type: "detail", detail: monitorStore.detail });
        else if (monitorStore.selection)
          frames.push({
            type: "detail",
            detail: projectMonitorDetail({
              selection: monitorStore.selection,
              projection: null,
              revision: monitorStore.nextDetailRevision(),
              unavailableReason: "Waiting for current thread detail",
              planUnavailableReason: "Waiting for current thread detail",
              childAttention: false,
            }),
          });
        frames.push(...monitorStore.replayResults(restoreIdentityReplay), {
          type: "viewState",
          state: monitorStore.viewState,
        });
        await sendView(true);
        for (const frame of frames) await sendFrame(frame);
      };
      try {
        await enqueue(replay);
      } catch {
        // Rebuild once from current state. A new peer can have no other updates to wake it.
        if (alive) await enqueue(replay);
      }
    };
    const actions = new MonitorActionController(router, publish);
    const unsubscribe = bridge.onIntent((intent) => {
      if (intent.type === "ready" || intent.type === "requestSnapshot") {
        void fullReplay(
          intent.type === "requestSnapshot" &&
            intent.restoreIdentityReplay?.publisherGeneration ===
              monitorStore.fence.publisherGeneration,
        ).catch(() => undefined);
        return;
      }
      if (intent.type === "setViewState") {
        if (monitorStore.editViewState(intent.state))
          void publish({ type: "viewState", state: monitorStore.viewState }).catch(() => undefined);
        return;
      }
      if (intent.type === "requestMore") {
        monitorStore.more(intent.group);
        return;
      }
      if (intent.type === "editDraft") {
        const thread = monitorInputFor(
          appAtomRegistry.get(monitorInputsAtom),
          intent.draft.environmentId,
        )?.threads.find(
          (thread) =>
            thread.id === intent.draft.threadId &&
            thread.deletedAt === null &&
            thread.archivedAt === null,
        );
        if (thread && monitorStore.edit(intent.draft))
          void publish({ type: "draft", draft: intent.draft }).catch(() => undefined);
        return;
      }
      if (intent.type === "selectDetail") {
        if (
          monitorStore.fence.accepts(intent) &&
          monitorInputFor(
            appAtomRegistry.get(monitorInputsAtom),
            intent.environmentId,
          )?.threads.some(
            (thread) =>
              thread.id === intent.threadId &&
              thread.deletedAt === null &&
              thread.archivedAt === null,
          )
        )
          monitorStore.select({ ...refOf(intent), selectionId: intent.selectionId });
        return;
      }
      if (intent.type === "releaseDetail") {
        if (
          monitorStore.fence.accepts(intent) &&
          monitorStore.selection?.selectionId === intent.selectionId
        )
          monitorStore.select(null);
        return;
      }
      if (
        intent.type === "setExpanded" ||
        intent.type === "hide" ||
        intent.type === "environmentInvalidated"
      )
        return;
      void actions.dispatch(intent).catch(() => undefined);
    });
    monitorStore.bindInvalidator(
      (frame) => {
        list.invalidate();
        invalidation = invalidation + 1;
        delivered = null;
        return bridge.invalidateEnvironment(frame);
      },
      () => appAtomRegistry.refresh(monitorInputsAtom),
    );
    const stopState = bridge.onState(setMonitorNativeState);
    let observedRevision = monitorStore.snapshotRevision;
    const stopStore = monitorStore.subscribe(() => {
      if (observedRevision === monitorStore.snapshotRevision) return;
      observedRevision = monitorStore.snapshotRevision;
      scheduleView();
    });
    const stopTheme = observeMonitorTheme((next) => {
      theme = next;
      if (initialized)
        void publish({
          type: "theme",
          publisherGeneration: monitorStore.fence.publisherGeneration,
          theme: next,
        }).catch(() => undefined);
    });
    void publish({ type: "reset", publisherGeneration: monitorStore.fence.publisherGeneration })
      .then(async () => {
        const before = readMonitorNativeState();
        const state = await bridge.getState();
        if (!alive) return;
        if (before === readMonitorNativeState()) setMonitorNativeState(state);
        initialized = true;
        await fullReplay();
        if (alive) document.documentElement.dataset.threadMonitorPublisherReady = "true";
      })
      .catch(() => {
        if (!alive) return;
        setMonitorNativeState({
          supported: false,
          enabled: false,
          visible: false,
          mainVisible: true,
          mainFocused: false,
          expanded: false,
          reason: "Thread monitor publisher is unavailable",
        });
      });
    return () => {
      delete document.documentElement.dataset.threadMonitorPublisherReady;
      alive = false;
      unsubscribe();
      stopState();
      stopStore();
      stopTheme();
      if (scheduled !== null) clearTimeout(scheduled);
      if (retry !== null) clearTimeout(retry);
      monitorStore.bindInvalidator(null);
      transport.current = null;
      list.dispose();
      setMonitorNativeState(null);
    };
  }, [router]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Mount only the selected external thread-detail subscription and fence its cleanup.
  useEffect(() => {
    if (!selection || !native?.visible || !monitorStore.fence.accepts(selection)) return;
    const atom = environmentThreadDetails.stateAtom(selection);
    const unmount = appAtomRegistry.mount(atom);
    let released = false;
    let lastPublished: ThreadMonitorDetail | null = null;
    let lastStateStatus: string | null = null;
    let lastThreadStatusKey: string | null = null;
    let lastPendingDecisionIds: ReadonlySet<RuntimeRequestId> | undefined;
    let coalesceTimer: ReturnType<typeof setTimeout> | null = null;
    type PendingDetail = {
      readonly detail: ThreadMonitorDetail;
      readonly pendingRequests: ReturnType<typeof derivePendingThreadRequests> | null;
      readonly pendingDecisionIds: ReadonlySet<RuntimeRequestId> | undefined;
      readonly stateStatus: string;
      readonly threadStatusKey: string;
    };
    let pending: PendingDetail | null = null;

    const cancelCoalesce = () => {
      if (coalesceTimer !== null) {
        clearTimeout(coalesceTimer);
        coalesceTimer = null;
      }
      pending = null;
    };

    const commitDetail = (candidate: PendingDetail) => {
      if (
        released ||
        !monitorStore.fence.accepts(selection) ||
        monitorStore.selection?.selectionId !== selection.selectionId
      ) {
        return;
      }
      const stamped: ThreadMonitorDetail = {
        ...candidate.detail,
        revision: monitorStore.nextDetailRevision(),
      };
      lastPublished = stamped;
      lastStateStatus = candidate.stateStatus;
      lastThreadStatusKey = candidate.threadStatusKey;
      lastPendingDecisionIds = candidate.pendingDecisionIds;
      monitorStore.setDetail(stamped, candidate.pendingDecisionIds);
      const request = candidate.pendingRequests?.userInputs[0];
      if (request && !monitorStore.drafts.has(monitorDraftKey(selection, request.requestId))) {
        const seeded = seedUserInputDraftAnswers(request.questions, {});
        const answers = Object.fromEntries(
          Object.entries(seeded).flatMap(([id, answer]) =>
            answer.customAnswer === undefined ? [] : [[id, answer.customAnswer]],
          ),
        );
        const draft = {
          ...monitorStore.draft(selection, request.requestId),
          revision: 1,
          answers,
        };
        monitorStore.edit(draft);
        void transport.current?.({ type: "draft", draft }).catch(() => undefined);
      }
      void transport.current?.({ type: "detail", detail: stamped }).catch(() => undefined);
    };

    const update = () => {
      if (
        released ||
        !monitorStore.fence.accepts(selection) ||
        monitorStore.selection?.selectionId !== selection.selectionId
      )
        return;
      const state = appAtomRegistry.get(atom);
      const projection = Option.getOrNull(state.data);
      const currentInputs = appAtomRegistry.get(monitorInputsAtom);
      const input = monitorInputFor(currentInputs, selection.environmentId);
      const thread = input?.threads.find((thread) => thread.id === selection.threadId);
      const reason =
        state.status !== "live" || Option.isSome(state.error)
          ? "Waiting for current thread detail"
          : input?.environment.transport !== "connected" || input.environment.freshness !== "live"
            ? "Waiting for current environment data"
            : !input.canOperate
              ? "Operation permission required"
              : !thread || thread.deletedAt !== null
                ? "Thread is unavailable"
                : null;
      const detail = projectMonitorDetail({
        selection,
        projection,
        revision: (lastPublished?.revision ?? 0) + 1,
        unavailableReason: reason,
        planUnavailableReason:
          reason ??
          (thread ? monitorPlanUnavailableReason(thread, projection) : "Thread is unavailable"),
        childAttention:
          monitorStore.rows.find((row) => sameThread(row, selection))?.pendingChildAttention !=
          null,
      });
      const pendingRequests =
        projection && reason === null ? derivePendingThreadRequests(projection) : null;
      const pendingDecisionIds =
        projection && reason === null ? pendingDecisionRequestIds(projection) : undefined;
      const threadStatusKey = thread
        ? `${thread.status}:${thread.activityRunStatus ?? ""}:${thread.deletedAt !== null}`
        : "missing";

      if (lastPublished !== null && sameDetailContent(lastPublished, detail)) {
        cancelCoalesce();
        lastStateStatus = state.status;
        lastThreadStatusKey = threadStatusKey;
        if (!sameRuntimeRequestIdSet(lastPendingDecisionIds, pendingDecisionIds)) {
          lastPendingDecisionIds = pendingDecisionIds;
          monitorStore.setDetail(lastPublished, pendingDecisionIds);
        }
        return;
      }

      const candidate: PendingDetail = {
        detail,
        pendingRequests,
        pendingDecisionIds,
        stateStatus: state.status,
        threadStatusKey,
      };
      const immediate =
        lastPublished === null ||
        state.status !== lastStateStatus ||
        threadStatusKey !== lastThreadStatusKey ||
        detail.unavailableReason !== lastPublished.unavailableReason ||
        !Equal.equals(detail.request, lastPublished.request) ||
        !Equal.equals(detail.plan, lastPublished.plan) ||
        !sameRuntimeRequestIdSet(lastPendingDecisionIds, pendingDecisionIds);

      if (immediate) {
        cancelCoalesce();
        commitDetail(candidate);
        return;
      }

      pending = candidate;
      if (coalesceTimer === null) {
        coalesceTimer = setTimeout(() => {
          coalesceTimer = null;
          if (released || pending === null) return;
          const next = pending;
          pending = null;
          commitDetail(next);
        }, DETAIL_STREAM_COALESCE_MS);
      }
    };
    const unsubscribe = appAtomRegistry.subscribe(atom, update);
    const stopInputs = appAtomRegistry.subscribe(monitorInputsAtom, update);
    update();
    return monitorStore.bindDetailRelease(() => {
      if (released) return;
      released = true;
      cancelCoalesce();
      stopInputs();
      unsubscribe();
      unmount();
    });
  }, [selection, native?.visible]);
  return null;
}
