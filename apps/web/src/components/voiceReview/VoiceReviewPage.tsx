import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ThreadRegistryComposedSnapshot,
  ThreadRegistryWorkstreams,
} from "@t3tools/contracts/threadRegistry";
import type {
  VoiceReviewDirectDeliveryReceipt,
  VoiceReviewDraft,
  VoiceReviewDraftList,
  VoiceReviewRecentEntry,
  VoiceReviewRecentList,
} from "@t3tools/contracts/voiceReview";
import { personalWorkstreamClosedLifecycle } from "@t3tools/client-runtime/jones/workstreams/personal";
import { PENDING_READ_INTERVAL_MS } from "@t3tools/client-runtime/jones/prompt-sync";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { InboxIcon } from "lucide-react";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Skeleton } from "../ui/skeleton";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { promptAttention } from "../../jones/workQueue/promptAttention";
import {
  pendingPromptItem,
  voiceItemKey,
  type PromptItem,
} from "../../jones/workQueue/promptItems";
import { type PromptCount } from "../../jones/workQueue/promptOrganize";
import {
  draftStatus,
  NEEDS_DESTINATION,
  promptProgressSteps,
  routingStateLabel,
  textStateLabel,
} from "../../jones/workQueue/promptPresentation";
import {
  PromptAction,
  PromptActions,
  PromptDetail,
  PromptDisclosure,
  PromptEvidence,
} from "../../jones/workQueue/PromptDetail";
import {
  filteredPromptGroups,
  PromptFilteredEmpty,
  type PromptListView,
} from "../../jones/workQueue/PromptToolbar";
import { promptLink } from "../../jones/workQueue/promptSearch";
import { PromptMasterDetail } from "../../jones/workQueue/PromptList";
import { PromptProgress } from "../../jones/workQueue/PromptProgress";
import {
  displayText,
  threadHref,
  usePromptTime,
  type PromptRowView,
} from "../../jones/workQueue/PromptRow";
import { usePersonalWorkstreams } from "../../state/workstreamsPersonal";
import { formatReviewTimeLong, useReviewTime } from "../../jones/workQueue/reviewTime";
import { useVoiceReview } from "./useVoiceReview";
import { usePromptReads, type VoiceReviewReads } from "./promptReads";
import { RoutingDiagnostics } from "./RoutingDiagnostics";
import {
  draftTextDeadline,
  pendingCompositionError,
  remainingSeconds,
  reviewedSendBlocker,
  VOICE_REVIEW_TEXT_LIMIT,
  VoiceReviewActions,
  pendingReadError,
  pendingReadBlocks,
  type PendingReviewAction,
  type PendingSendOptions,
  type VoiceReviewTransport,
} from "./voiceReviewActions";

const PENDING_LIMIT = 50;
const terminalStates: ReadonlySet<string> = new Set(["released", "deleted", "expired"]);
const noDrafts: readonly VoiceReviewDraft[] = [];
export const RELEASED_WAITING_LABEL = "Released · waiting for the Queued read";
/** Longest a released row waits for the recent read before it leaves Pending. */
export const RELEASED_WAIT_MS = 60_000;
const DELETED_MEMORY = 50;

// Reopened views and lists already in flight must respect a confirmed terminal revision.
function terminalRevision(draft: VoiceReviewDraft) {
  const ended = { ...draft, text: null };
  return (list: VoiceReviewDraftList) => {
    const superseded = (row: VoiceReviewDraft) =>
      row.id === ended.id &&
      row.source_id === ended.source_id &&
      row.revision <= ended.revision &&
      !terminalStates.has(row.state);
    if (!list.drafts.some(superseded)) return list;
    return { ...list, drafts: list.drafts.map((row) => (superseded(row) ? ended : row)) };
  };
}

/**
 * A draft observed released, kept without its text until the recent read lists it. `draft` is
 * null once it should no longer show; the entry itself is dropped once no read reports it.
 */
interface ReleasedEntry {
  readonly draft: VoiceReviewDraft | null;
  readonly until: number;
}

/** Share of a running review countdown still left, for the row's progress line. */
function countdownShare(draft: VoiceReviewDraft, seconds: number | null) {
  if (draft.state !== "held" || seconds === null || seconds <= 0 || draft.due_at === null)
    return null;
  const total = Date.parse(draft.due_at) - Date.parse(draft.created_at);
  if (!Number.isFinite(total) || total <= 0) return null;
  return Math.min(1, (seconds * 1000) / total);
}

function releasedDeadline(draft: VoiceReviewDraft, observedAt: number) {
  const expires = Date.parse(draft.expires_at ?? "");
  const serverNow = Date.parse(draft.server_now ?? "");
  const retained =
    Number.isFinite(expires) && Number.isFinite(serverNow) ? expires - serverNow : Infinity;
  return observedAt + Math.max(0, Math.min(RELEASED_WAIT_MS, retained));
}

/** The observation with the highest revision; earlier candidates win a tie. */
function newestDraft(...candidates: readonly (VoiceReviewDraft | undefined)[]) {
  let newest: VoiceReviewDraft | undefined;
  for (const candidate of candidates) {
    if (candidate && (!newest || candidate.revision > newest.revision)) newest = candidate;
  }
  return newest;
}

/** An immutable view of one draft's action controller, rebuilt whenever it changes. */
interface PendingDraftView {
  readonly draft: VoiceReviewDraft;
  readonly text: string;
  readonly effectiveText: string;
  readonly unsavedText: string | null;
  readonly unsavedInstructions: string | null;
  readonly textDeadline: number;
  readonly instructions: string;
  readonly workstreamId: string | null;
  readonly sendOptions: PendingSendOptions;
  readonly hasChanges: boolean;
  readonly needsSave: boolean;
  readonly canType: boolean;
  readonly reviewRequired: boolean;
  readonly ownsEdit: boolean;
  readonly busy: boolean;
  readonly uncertain: boolean;
  readonly error: string | null;
  readonly outcome: string | null;
  readonly gone: boolean;
  readonly observedAt: number;
  readonly dirty: boolean;
  readonly retained: boolean;
}

/**
 * Owns one `VoiceReviewActions` controller per pending draft so edits, in-flight actions and
 * uncertain outcomes survive selection changes and incomplete Pending samples.
 */
class PendingDraftStore {
  private readonly controllers = new Map<
    string,
    { readonly actions: VoiceReviewActions; readonly unsubscribe: () => void }
  >();
  private readonly listeners = new Set<() => void>();
  private listed: ReadonlySet<string> = new Set();
  /**
   * Text-free copies of ended drafts whose controllers were dropped, kept until a read reports
   * a newer revision or no longer reports the draft, so a stale listing cannot revive it.
   */
  private ended = new Map<
    string,
    {
      readonly draft: VoiceReviewDraft;
      readonly outcome: string | null;
      readonly observedAt: number;
    }
  >();
  private snapshot: {
    readonly views: ReadonlyMap<string, PendingDraftView>;
    readonly deletedKeys: ReadonlySet<string>;
  } = { views: new Map(), deletedKeys: new Set() };
  /** Drafts this tab deleted, newest last, so the detail pane can confirm the deletion. */
  private deletedIds: string[] = [];
  constructor(
    private readonly transport: VoiceReviewTransport,
    private readonly pending: VoiceReviewReads["pending"],
  ) {}
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  getSnapshot = () => this.snapshot;
  private publish = () => {
    for (const [id, { actions }] of this.controllers) {
      if (actions.draft.state === "deleted" && actions.outcome !== null && !this.deleted(id)) {
        this.deletedIds = [...this.deletedIds, id].slice(-DELETED_MEMORY);
      }
    }
    for (const [id, controller] of this.controllers) {
      const { actions } = controller;
      if (actions.hasLocalWork) continue;
      // An ended prompt with no local work drops its controller and text even while the last
      // successful read still lists it; only a text-free copy of the draft remains.
      const ended = terminalStates.has(actions.draft.state);
      if (!ended && this.listed.has(id)) continue;
      if (ended) {
        this.ended.set(id, {
          draft: { ...actions.draft, text: null },
          outcome: actions.outcome,
          observedAt: actions.observedAt,
        });
      }
      controller.unsubscribe();
      this.controllers.delete(id);
    }
    const views = new Map([
      ...[...this.ended].map(([id, { draft, outcome, observedAt }]): [string, PendingDraftView] => [
        id,
        {
          draft,
          text: "",
          effectiveText: "",
          unsavedText: null,
          unsavedInstructions: null,
          textDeadline: -Infinity,
          instructions: "",
          workstreamId: null,
          sendOptions: { kind: "checking" },
          hasChanges: false,
          needsSave: false,
          canType: false,
          reviewRequired: false,
          ownsEdit: false,
          busy: false,
          uncertain: false,
          error: null,
          outcome,
          gone: false,
          observedAt,
          dirty: false,
          retained: false,
        },
      ]),
      ...[...this.controllers].map(([id, { actions }]): [string, PendingDraftView] => [
        id,
        {
          draft: actions.draft,
          text: actions.text,
          effectiveText: actions.composition.text,
          unsavedText: actions.unsavedComposition.text,
          unsavedInstructions: actions.unsavedComposition.instructions,
          textDeadline: actions.textDeadline,
          instructions: actions.instructions,
          workstreamId: actions.workstreamId,
          sendOptions: actions.sendOptions,
          hasChanges: actions.hasChanges,
          needsSave: actions.needsSave,
          canType: actions.canType,
          reviewRequired: actions.reviewRequired,
          ownsEdit: actions.editHandle !== null,
          busy: actions.busy,
          uncertain: actions.uncertain,
          error: actions.error,
          outcome: actions.outcome,
          gone: actions.gone,
          observedAt: actions.observedAt,
          dirty: actions.hasLocalWork,
          retained: !this.listed.has(id),
        },
      ]),
    ]);
    this.snapshot = {
      views,
      deletedKeys: new Set(this.deletedIds.map((id) => voiceItemKey(id))),
    };
    for (const listener of this.listeners) listener();
  };
  private deleted(id: string) {
    return this.deletedIds.includes(id);
  }
  sync(drafts: readonly VoiceReviewDraft[], startedAt: number, brokerClock?: string) {
    this.listed = new Set(
      drafts.filter((draft) => !terminalStates.has(draft.state)).map(({ id }) => id),
    );
    const reported = new Map(drafts.map((draft) => [draft.id, draft]));
    for (const [id, { draft }] of this.ended) {
      const read = reported.get(id);
      if (read === undefined || read.revision > draft.revision) this.ended.delete(id);
    }
    for (const draft of drafts) {
      const textDeadline = draftTextDeadline(draft, startedAt, brokerClock);
      const existing = this.controllers.get(draft.id);
      if (existing) {
        existing.actions.receive(draft, textDeadline);
        continue;
      }
      // A listing older than an ended draft this tab observed cannot revive it.
      if (!this.listed.has(draft.id) || this.ended.has(draft.id)) continue;
      const actions = new VoiceReviewActions(draft, this.transport, textDeadline);
      const unsubscribe = actions.subscribe(() => {
        if (terminalStates.has(actions.draft.state)) {
          this.pending.reconcile(terminalRevision(actions.draft));
        }
        this.publish();
      });
      this.controllers.set(draft.id, { actions, unsubscribe });
    }
    this.publish();
    // An unknown outcome rechecks itself when its prompt leaves Pending and after the settle
    // window, each at most once, on the next list read rather than on a timer.
    for (const [id, { actions }] of this.controllers) {
      if (actions.claimAutoRecheck(this.listed.has(id))) void actions.reconcile(false);
    }
  }
  act(
    id: string,
    action: PendingReviewAction,
    availableWorkstreamIds: ReadonlySet<string>,
    capturedTextRetained: boolean,
  ) {
    void this.controllers
      .get(id)
      ?.actions.act(
        action,
        availableWorkstreamIds,
        () => capturedTextRetained && this.listed.has(id),
      );
  }
  setText(id: string, text: string, capturedTextRetained: boolean) {
    this.controllers.get(id)?.actions.setText(text, capturedTextRetained);
  }
  setInstructions(id: string, instructions: string, capturedTextRetained: boolean) {
    this.controllers.get(id)?.actions.setInstructions(instructions, capturedTextRetained);
  }
  setWorkstream(id: string, workstreamId: string | null) {
    this.controllers.get(id)?.actions.setWorkstream(workstreamId);
  }
  checkSendOptions(id: string) {
    void this.controllers.get(id)?.actions.checkSendOptions();
  }
  invalidateSendOptions(id: string) {
    this.controllers.get(id)?.actions.invalidateSendOptions();
  }
  reconcile(id: string) {
    void this.controllers.get(id)?.actions.reconcile();
  }
}

/**
 * The Pending stage for one environment. It stays mounted on every pane to keep local work.
 * Rows show the newest list or controller revision. A draft seen released stays read-only and
 * uncounted until `recentDraftIds` has it; `onReleased` fires when one is released or leaves.
 */
export function EnvironmentVoiceReview({
  environmentId,
  pane,
  onDirtyChange,
  unavailable = false,
  onPendingCountChange,
  listView,
  linkedKey,
  onLinkSelection,
  onReleased,
  recentDraftIds,
}: {
  environmentId: EnvironmentId;
  pane?: "pending" | "queued" | "sent";
  onDirtyChange?: (dirty: boolean) => void;
  unavailable?: boolean;
  onPendingCountChange?: (count: PromptCount | null) => void;
  listView?: PromptListView | undefined;
  linkedKey?: string | undefined;
  onLinkSelection?: ((key: string) => void) | undefined;
  onReleased?: (() => void) | undefined;
  /** Draft IDs in the latest recent read; null while unknown. Omit to drop released rows. */
  recentDraftIds?: ReadonlySet<string> | null | undefined;
}) {
  const voice = useVoiceReview(environmentId);
  const { transport, review } = voice;
  const reads = usePromptReads(voice);
  const gt = useGT();
  const pendingRead = useSyncExternalStore(
    reads.pending.subscribe,
    reads.pending.getSnapshot,
    reads.pending.getSnapshot,
  );
  // A read from before this view opened is shown only while it is as young as the cadence
  // keeps it, such as the source check's read: an older one could offer actions on a revision
  // that has moved on. Subscribing reads anything older at once.
  const [openedAt] = useState(() => performance.now());
  const current = (receivedAt: number) => receivedAt >= openedAt - PENDING_READ_INTERVAL_MS;
  const observation =
    pendingRead.observation !== null && current(pendingRead.observation.receivedAt)
      ? pendingRead.observation
      : null;
  const failure =
    pendingRead.failure !== null &&
    (current(pendingRead.failure.receivedAt) || pendingRead.failure.kind === "refused")
      ? pendingRead.failure
      : null;
  const drafts = observation?.value.drafts ?? noDrafts;
  const omittedDrafts = observation?.value.omitted_draft_count ?? 0;
  const loaded = observation !== null;
  // The tag stays with the message so only a lasting failure blocks actions.
  const readFailure =
    failure === null
      ? null
      : {
          message: pendingReadError(failure.error, loaded),
          blocks: pendingReadBlocks(failure.error),
        };
  const error = readFailure?.message ?? null;
  const loading = observation === null && failure === null;
  const [now, setNow] = useState(() => performance.now());
  const [store] = useState(() => new PendingDraftStore(transport, reads.pending));
  const { views, deletedKeys } = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );
  let latestNow = Math.max(now, observation?.receivedAt ?? 0, observation?.startedAt ?? 0);
  for (const view of views.values()) {
    if (view.observedAt > latestNow) latestNow = view.observedAt;
  }
  const pending = drafts.filter((draft) => !terminalStates.has(draft.state));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Apply committed server draft observations to the external action controllers.
  useEffect(() => {
    if (observation !== null)
      store.sync(observation.value.drafts, observation.startedAt, observation.value.server_now);
  }, [store, observation]);
  const retainReleased = recentDraftIds !== undefined;
  // Drafts observed released, kept text-free until the recent read lists them, their text
  // expires, or the wait ends. Entries whose draft no read reports any more are dropped.
  const [released, setReleased] = useState<ReadonlyMap<string, ReleasedEntry>>(() => new Map());
  const observedReleased = [...[...views.values()].map((view) => view.draft), ...drafts].filter(
    (draft) => draft.state === "released",
  );
  if (retainReleased) {
    const next = new Map(released);
    let changed = false;
    for (const draft of observedReleased) {
      const known = next.get(draft.id);
      if (known && (known.draft === null || known.draft.revision >= draft.revision)) continue;
      next.set(draft.id, {
        draft: { ...draft, text: null },
        until: known?.until ?? releasedDeadline(draft, latestNow),
      });
      changed = true;
    }
    const reported = new Set(observedReleased.map(({ id }) => id));
    for (const [id, entry] of next) {
      if (entry.draft === null) {
        if (reported.has(id)) continue;
        next.delete(id);
      } else if (recentDraftIds?.has(id) || latestNow >= entry.until) {
        next.set(id, { draft: null, until: entry.until });
      } else {
        continue;
      }
      changed = true;
    }
    if (changed) setReleased(next);
  }
  let minReleasedUntil = Infinity;
  if (retainReleased) {
    for (const entry of released.values()) {
      if (entry.draft !== null && entry.until < minReleasedUntil) {
        minReleasedUntil = entry.until;
      }
    }
  }
  const announced = useRef(new Set<string>());
  const previousPending = useRef<ReadonlySet<string> | null>(null);
  const notifyReleased = useEffectEvent(() => onReleased?.());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Ask the owner of the recent read for one read when a draft is released or leaves Pending.
  useEffect(() => {
    // Losing access to the list is not evidence that any draft left Pending.
    if (!loaded) return;
    const listed = new Set(
      drafts.filter((draft) => !terminalStates.has(draft.state)).map(({ id }) => id),
    );
    const departed = [
      ...[...views.values()]
        .map((view) => view.draft)
        .filter((draft) => draft.state === "released")
        .map(({ id }) => id),
      ...drafts.filter((draft) => draft.state === "released").map(({ id }) => id),
      ...[...(previousPending.current ?? [])].filter((id) => !listed.has(id)),
    ];
    previousPending.current = listed;
    let fire = false;
    for (const id of departed) {
      if (announced.current.has(id)) continue;
      announced.current.add(id);
      fire = true;
    }
    // An ID no read or controller reports cannot depart again, so it need not be remembered.
    const known = new Set([...drafts.map(({ id }) => id), ...views.keys()]);
    for (const id of announced.current) if (!known.has(id)) announced.current.delete(id);
    if (fire) notifyReleased();
  }, [drafts, views, loaded]);
  const dirty = [...views.values()].some((view) => view.dirty);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Report retained local work to the page leave guard.
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Release the page leave guard when this environment's pending stage unmounts.
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  const pendingIds = new Set(pending.map(({ id }) => id));
  const listedById = new Map(drafts.map((draft) => [draft.id, draft]));
  const items: PromptItem[] = [];
  const releasedWaiting = new Set<string>();
  let counted = 0;
  let nextExpiry = Infinity;
  const showCapturedText = new Set<string>();
  const candidateIds = new Set([
    ...pending.map(({ id }) => id),
    ...[...views.values()].filter((view) => view.dirty).map((view) => view.draft.id),
    ...(retainReleased ? [...released].flatMap(([id, entry]) => (entry.draft ? [id] : [])) : []),
  ]);
  for (const id of candidateIds) {
    const view = views.get(id);
    const releasedDraft = released.get(id)?.draft ?? undefined;
    const draft = newestDraft(view?.draft, listedById.get(id), releasedDraft);
    if (!draft) continue;
    const dirty = view?.dirty ?? false;
    if (draft.state === "released" && !dirty) {
      if (!retainReleased || !releasedDraft) continue;
      releasedWaiting.add(id);
      items.push(pendingPromptItem(releasedDraft));
      continue;
    } else if (terminalStates.has(draft.state) && !dirty) {
      continue;
    } else if (!terminalStates.has(draft.state) && pendingIds.has(id)) {
      counted++;
    }
    const listed = listedById.get(id);
    const sameRevision = listed?.revision === draft.revision;
    const deadline = Math.min(
      view?.draft === draft ? view.textDeadline : Infinity,
      sameRevision && observation !== null
        ? draftTextDeadline(listed, observation.startedAt, observation.value.server_now)
        : Infinity,
    );
    const retained =
      !readFailure?.blocks &&
      !view?.gone &&
      draft.text !== null &&
      (!sameRevision || listed.text !== null) &&
      pendingIds.has(id) &&
      draft.state !== "deleted" &&
      draft.state !== "expired" &&
      latestNow < deadline;
    if (retained) {
      showCapturedText.add(id);
      nextExpiry = Math.min(nextExpiry, deadline);
    }
    items.push(pendingPromptItem(retained ? draft : { ...draft, text: null }));
  }
  const nextDeadline = Math.min(nextExpiry, minReleasedUntil);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Withdraw cached captured text and expire released-wait rows at their exact deadlines, even when hidden or returning from background.
  useEffect(() => {
    if (!Number.isFinite(nextDeadline)) return;
    let timer: number | undefined;
    const check = () => {
      window.clearTimeout(timer);
      const current = performance.now();
      if (current >= nextDeadline) {
        setNow(current);
        return;
      }
      timer = window.setTimeout(
        check,
        Math.max(1, Math.min(Math.ceil(nextDeadline - current), 2_147_483_647)),
      );
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") check();
    };
    check();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [nextDeadline]);
  // No count until a read succeeds, so a failed first read never shows as zero.
  const pendingCount = loaded ? counted : null;
  const qualifier: PromptCount["qualifier"] =
    unavailable || error !== null
      ? "?"
      : drafts.length >= PENDING_LIMIT || omittedDrafts > 0
        ? "+"
        : "";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Publish the pending count to the page tabs when it changes.
  useEffect(() => {
    onPendingCountChange?.(pendingCount === null ? null : { count: pendingCount, qualifier });
  }, [pendingCount, qualifier, onPendingCountChange]);

  // Preserved local edits cannot authorize actions after the source withdrew its sample.
  const blocked = unavailable || !loaded || (readFailure?.blocks ?? false);
  const localAttention = (item: PromptItem) => {
    const view = item.draft ? views.get(item.draft.id) : undefined;
    return { uncertain: view?.uncertain ?? false, ownsEdit: view?.ownsEdit ?? false };
  };
  const groups = filteredPromptGroups(
    items,
    "pending",
    listView,
    {
      attention: (item) => promptAttention(item, localAttention(item)),
      destinationLabel: (item) =>
        displayText(item.draft?.routing_target, "Destination not observed yet"),
      workstream: () => null,
      queueStateLabel: () => "",
    },
    () => [],
  );
  const wide = useMediaQuery("md");
  const [localSelection, setSelected] = useState<string | null>(null);
  const selected = linkedKey ?? localSelection;
  const [switchTo, setSwitchTo] = useState<string | null>(null);
  const firstKey = groups[0]?.items[0]?.key ?? null;
  if (wide && selected === null && firstKey !== null) setSelected(firstKey);
  const selectedItem = items.find((item) => item.key === selected) ?? null;
  const deletedSelection = selected !== null && deletedKeys.has(selected);
  const selectedDirty =
    selectedItem?.draft !== null && selectedItem?.draft !== undefined
      ? (views.get(selectedItem.draft.id)?.dirty ?? false)
      : false;
  const commitSelection = (key: string) => {
    setSelected(key);
    setSwitchTo(null);
    onLinkSelection?.(key);
  };
  const choose = (key: string) => {
    if (key === selected) return;
    if (selectedDirty) setSwitchTo(key);
    else commitSelection(key);
  };
  const formatTime = usePromptTime();
  const reviewTime = useReviewTime(environmentId);
  const pendingPaneActive = pane === undefined || pane === "pending";
  let maxCountdownEnd = -Infinity;
  for (const item of items) {
    const draft = item.draft;
    if (
      !draft ||
      draft.state !== "held" ||
      draft.remaining_ms === null ||
      draft.remaining_ms <= 0
    ) {
      continue;
    }
    const observedAt = views.get(draft.id)?.observedAt ?? latestNow;
    const endAt = observedAt + draft.remaining_ms;
    if (endAt > maxCountdownEnd) maxCountdownEnd = endAt;
  }
  return (
    <div hidden={!pendingPaneActive} className="min-w-0 space-y-3">
      {error ? (
        <p role="alert" className="text-sm">
          {error}
        </p>
      ) : null}
      {switchTo !== null ? (
        <Alert variant="warning">
          <AlertTitle>Switch prompts?</AlertTitle>
          <AlertDescription>
            This prompt has unsaved changes, an action in progress, or an outcome that is not
            confirmed. Switching keeps that work with this prompt. It does not save, resume, or
            retry anything.
          </AlertDescription>
          <AlertAction>
            <Button variant="outline" onClick={() => setSwitchTo(null)}>
              Keep reviewing
            </Button>
            <Button
              onClick={() => {
                commitSelection(switchTo);
              }}
            >
              Switch prompt
            </Button>
          </AlertAction>
        </Alert>
      ) : null}
      {omittedDrafts > 0 ? (
        <p role="status" className="text-xs text-muted-foreground">
          {gt`${plural(
            { count: omittedDrafts },
            {
              one: part`${{ count: omittedDrafts }} prompt could not be read and is not shown.`,
              other: part`${{ count: omittedDrafts }} prompts could not be read and are not shown.`,
            },
          )}`}
        </p>
      ) : null}
      {qualifier !== "" && pending.length > 0 ? (
        <p className="text-xs text-muted-foreground">Searching {pending.length} loaded prompts.</p>
      ) : null}
      {loading && drafts.length === 0 ? (
        <div role="status" aria-label="Loading voice prompts…" className="space-y-1.5">
          <p className="text-sm text-muted-foreground">
            <T>Loading voice prompts…</T>
          </p>
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : (
        <PendingPromptsStage
          environmentId={environmentId}
          active={pendingPaneActive}
          groups={groups}
          items={items}
          views={views}
          releasedWaiting={releasedWaiting}
          showCapturedText={showCapturedText}
          selected={selected}
          selectedItem={selectedItem}
          deletedSelection={deletedSelection}
          linkedKey={linkedKey}
          listView={listView}
          blocked={blocked}
          omittedDrafts={omittedDrafts}
          error={error}
          reviewTime={reviewTime}
          formatTime={formatTime}
          store={store}
          fetchDiagnostics={review.diagnostics}
          onChoose={choose}
          onLinkSelection={onLinkSelection}
          baseNow={latestNow}
          maxCountdownEnd={maxCountdownEnd}
        />
      )}
    </div>
  );
}

/**
 * Isolated 1s countdown clock mounted only while the Pending pane is visible and at least one
 * held prompt is actively counting down.
 */
function HoldCountdownTicker({ onTick }: { readonly onTick: (now: number) => void }) {
  const tick = useEffectEvent(() => {
    if (document.visibilityState === "visible") onTick(performance.now());
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Drive the 1s hold countdown only while Pending is visible and a held prompt is counting down.
  useEffect(() => {
    tick();
    const interval = window.setInterval(tick, 1000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);
  return null;
}

function PendingPromptsStage({
  environmentId,
  active,
  groups,
  items,
  views,
  releasedWaiting,
  showCapturedText,
  selected,
  selectedItem,
  deletedSelection,
  linkedKey,
  listView,
  blocked,
  omittedDrafts,
  error,
  reviewTime,
  formatTime,
  store,
  fetchDiagnostics,
  onChoose,
  onLinkSelection,
  baseNow,
  maxCountdownEnd,
}: {
  readonly environmentId: EnvironmentId;
  readonly active: boolean;
  readonly groups: ReturnType<typeof filteredPromptGroups>;
  readonly items: readonly PromptItem[];
  readonly views: ReadonlyMap<string, PendingDraftView>;
  readonly releasedWaiting: ReadonlySet<string>;
  readonly showCapturedText: ReadonlySet<string>;
  readonly selected: string | null;
  readonly selectedItem: PromptItem | null;
  readonly deletedSelection: boolean;
  readonly linkedKey: string | undefined;
  readonly listView: PromptListView | undefined;
  readonly blocked: boolean;
  readonly omittedDrafts: number;
  readonly error: string | null;
  readonly reviewTime: ReturnType<typeof useReviewTime>;
  readonly formatTime: (ms: number) => string;
  readonly store: PendingDraftStore;
  readonly fetchDiagnostics: Parameters<typeof RoutingDiagnostics>[0]["fetchDiagnostics"];
  readonly onChoose: (key: string) => void;
  readonly onLinkSelection: ((key: string) => void) | undefined;
  readonly baseNow: number;
  readonly maxCountdownEnd: number;
}) {
  const gt = useGT();
  const [tickNow, setTickNow] = useState(baseNow);
  const now = Math.max(baseNow, tickNow);
  const hasActiveCountdown = active && Number.isFinite(maxCountdownEnd) && now < maxCountdownEnd;
  // A released or ended prompt with no local work shows only its text-free draft, never the
  // text a controller still holds from before the release.
  const textFree = (id: string) => {
    const view = views.get(id);
    return (
      releasedWaiting.has(id) ||
      (view !== undefined && !view.dirty && terminalStates.has(view.draft.state))
    );
  };
  const rows = (item: PromptItem): PromptRowView => {
    const view = item.draft ? views.get(item.draft.id) : undefined;
    const draft = item.draft!;
    const seconds = remainingSeconds(draft, Math.max(0, now - (view?.observedAt ?? now)));
    const observed = draftStatus(draft, {
      seconds,
      busy: view?.busy ?? false,
      uncertain: view?.uncertain ?? false,
      conflict: view?.reviewRequired ?? false,
      ownsEdit: view?.ownsEdit ?? false,
      unavailable: blocked,
      manualSend: reviewTime?.status === "ready",
    });
    const status = releasedWaiting.has(draft.id)
      ? { ...observed, label: RELEASED_WAITING_LABEL }
      : observed;
    const text = textFree(draft.id)
      ? draft.text
      : showCapturedText.has(draft.id)
        ? (view?.effectiveText ?? draft.text)
        : view?.unsavedText;
    return {
      key: item.key,
      environmentId,
      threadId: null,
      fallbackTitle: displayText(draft.routing_target, "Destination not observed yet"),
      destinationCount: 1,
      status,
      preview: text ? displayText(text, textStateLabel(item.text)) : textStateLabel(item.text),
      previewMuted: !text,
      source: draft.edited ? "Voice · edited" : "Voice",
      workstreams: [],
      promptHref: onLinkSelection
        ? promptLink({ source: environmentId, stage: "pending", prompt: item.key })
        : undefined,
      time: item.time,
      dirty: view?.dirty ?? false,
      gone: false,
      lead: "prompt",
      countdown: countdownShare(draft, seconds),
    };
  };
  return (
    <>
      {hasActiveCountdown ? <HoldCountdownTicker onTick={setTickNow} /> : null}
      <PromptMasterDetail
        label="Pending prompts"
        groups={groups.map((group) => ({
          key: group.key,
          label: group.label,
          rows: group.items.map(rows),
        }))}
        selectedKey={selected}
        onSelect={onChoose}
        viewKey={listView?.key}
        empty={
          listView && items.length > 0 ? (
            <PromptFilteredEmpty view={listView} />
          ) : error ? null : (
            <div className="rounded-xl border border-dashed">
              <Empty size="compact">
                <EmptyMedia variant="icon">
                  <InboxIcon aria-hidden />
                </EmptyMedia>
                <EmptyHeader>
                  <EmptyTitle>
                    {omittedDrafts > 0
                      ? gt`No readable prompts in this sample.`
                      : gt`No prompts waiting`}
                  </EmptyTitle>
                  {omittedDrafts === 0 ? (
                    <EmptyDescription>
                      {reviewTime?.status !== "ready"
                        ? gt`New voice prompts appear here for review. You can edit, pause, delete or send them.`
                        : reviewTime.settings.hold_seconds > 0
                          ? gt`New voice prompts wait here with ${{ duration: formatReviewTimeLong(reviewTime.settings.hold_seconds) }} to review. Nothing sends until you choose Send now.`
                          : gt`New voice prompts wait here until you send them. You can edit, pause or delete them first.`}
                    </EmptyDescription>
                  ) : null}
                </EmptyHeader>
              </Empty>
            </div>
          )
        }
        detail={
          selectedItem?.draft ? (
            <PendingPromptDetail
              key={selectedItem.key}
              item={selectedItem}
              environmentId={environmentId}
              active={active}
              view={views.get(selectedItem.draft.id)}
              textFree={textFree(selectedItem.draft.id)}
              capturedTextRetained={showCapturedText.has(selectedItem.draft.id)}
              now={now}
              unavailable={blocked}
              store={store}
              fetchDiagnostics={fetchDiagnostics}
              formatTime={formatTime}
              onSelectDependency={(id) => {
                const key = voiceItemKey(id);
                if (items.some((item) => item.key === key)) onChoose(key);
              }}
              dependencyPresent={(id) => items.some((item) => item.key === voiceItemKey(id))}
            />
          ) : selected !== null && deletedSelection ? (
            <DeletedPromptNotice />
          ) : selected !== null ? (
            <section className="rounded-md border p-4 text-sm text-muted-foreground">
              {linkedKey
                ? "This prompt is not in the current sample."
                : "This prompt left Pending. It may now be under Queued."}
            </section>
          ) : (
            <section className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">
              <T>Select a prompt to review it.</T>
            </section>
          )
        }
      />
    </>
  );
}

/** Confirms a deletion in the detail pane and moves focus there, since the row has left. */
function DeletedPromptNotice() {
  const gt = useGT();
  const ref = useRef<HTMLElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Move focus to the confirmation once, when the deleted prompt's row leaves the list.
  useLayoutEffect(() => {
    ref.current?.focus();
  }, []);
  return (
    <section
      ref={ref}
      tabIndex={-1}
      aria-label={gt`Deleted before send`}
      className="rounded-md border p-4 text-sm text-muted-foreground"
    >
      <p role="status" className="font-medium text-foreground">
        <T>Deleted before send</T>
      </p>
      <p>
        <T>This prompt will not be delivered.</T>
      </p>
    </section>
  );
}

function PendingPromptDetail({
  item,
  environmentId,
  active,
  view,
  textFree,
  capturedTextRetained,
  now,
  unavailable,
  store,
  fetchDiagnostics,
  formatTime,
  onSelectDependency,
  dependencyPresent,
}: {
  item: PromptItem;
  environmentId: EnvironmentId;
  active: boolean;
  view: PendingDraftView | undefined;
  /** Show only the item's text-free draft, ignoring any text the controller still holds. */
  textFree: boolean;
  capturedTextRetained: boolean;
  now: number;
  unavailable: boolean;
  store: PendingDraftStore;
  fetchDiagnostics: Parameters<typeof RoutingDiagnostics>[0]["fetchDiagnostics"];
  formatTime: (ms: number) => string;
  onSelectDependency: (id: string) => void;
  dependencyPresent: (id: string) => boolean;
}) {
  const reasonId = useId();
  const sendReasonId = useId();
  const resumeReasonId = useId();
  const promptId = useId();
  const instructionsId = useId();
  const workstreamPickerId = useId();
  const [routingOpen, setRoutingOpen] = useState(false);
  const draft = item.draft!;
  const destination = displayText(draft.routing_target, "Destination not observed yet");
  const ownsEdit = view?.ownsEdit ?? false;
  const editing = ownsEdit && draft.state === "editing";
  // A prompt readback no longer finds is treated as ended: only a local discard remains.
  const terminal = terminalStates.has(draft.state) || (view?.gone ?? false);
  const draftId = draft.id;
  const probeEnabled = active && view !== undefined && !unavailable && !terminal;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Observe capabilities for this visible draft and fence late responses when its binding changes.
  useEffect(() => {
    if (!probeEnabled) return;
    store.checkSendOptions(draftId);
    return () => store.invalidateSendOptions(draftId);
  }, [store, draftId, probeEnabled]);
  const { state: personal } = usePersonalWorkstreams();
  const source = personal.environments.find((entry) => entry.environmentId === environmentId);
  const scopedCatalog =
    source?.confirmed && (source.status === "ready" || source.status === "read_only")
      ? source.workstreams
      : undefined;
  const sendOptions = view?.sendOptions;
  const approvedIds = new Set(
    sendOptions?.kind === "available" ? sendOptions.options.workstream_ids : [],
  );
  const workstreams =
    scopedCatalog?.filter(
      (workstream) =>
        approvedIds.has(workstream.id) &&
        personalWorkstreamClosedLifecycle(personal, workstream) === null,
    ) ?? [];
  const availableWorkstreamIds = new Set(workstreams.map(({ id }) => id));
  const workstreamId = view?.workstreamId ?? null;
  const selectedWorkstream = workstreams.find(({ id }) => id === workstreamId);
  const reviewTime = useReviewTime(environmentId);
  const seconds = remainingSeconds(draft, Math.max(0, now - (view?.observedAt ?? now)));
  const status = draftStatus(draft, {
    seconds,
    busy: view?.busy ?? false,
    uncertain: view?.uncertain ?? false,
    conflict: view?.reviewRequired ?? false,
    ownsEdit,
    unavailable,
    manualSend: reviewTime?.status === "ready",
  });
  const reason = !view
    ? terminal
      ? null
      : "Preparing prompt actions…"
    : unavailable
      ? "Server disconnected or voice review unavailable. Actions are unavailable."
      : view.busy
        ? "Working…"
        : view.uncertain
          ? "Outcome unknown. Check the current state before acting again."
          : null;
  const text = textFree
    ? (draft.text ?? "")
    : capturedTextRetained
      ? (view?.text ?? draft.text ?? "")
      : (view?.unsavedText ?? "");
  const instructions = capturedTextRetained ? view?.instructions : view?.unsavedInstructions;
  const blockedReason =
    reason ?? (view?.reviewRequired ? "Check the current state before acting again." : null);
  const editReason =
    draft.state === "editing" && !ownsEdit
      ? "Another session holds the edit. Pause the prompt or wait until that edit ends."
      : null;
  const trimmedInstructions = instructions?.trim();
  const compositionError = pendingCompositionError({
    text: capturedTextRetained ? (view?.effectiveText ?? text) : text,
    ...(trimmedInstructions ? { instructions: trimmedInstructions } : {}),
  });
  const saveReason = blockedReason ?? editReason ?? compositionError;
  const blockedOnEarlierPrompt =
    sendOptions?.kind === "available" &&
    !sendOptions.options.can_send_without_workstream &&
    sendOptions.options.workstream_ids.length === 0 &&
    (draft.routing_state === "awaiting_dependency" || draft.reason === "awaiting_dependency");
  const destinationIssue = blockedOnEarlierPrompt
    ? "Waiting for an earlier prompt. Check send options again after it clears."
    : sendOptions
      ? reviewedSendBlocker(sendOptions, workstreamId, availableWorkstreamIds)
      : null;
  const sendReason = saveReason ?? destinationIssue;
  const pause = draft.state === "held" || (draft.state === "editing" && !ownsEdit);
  const resumeIssue =
    workstreamId !== null
      ? "Clear the selected Workstream before resuming."
      : view?.needsSave || editing
        ? "Save or discard your changes before resuming."
        : null;
  const pauseReason = blockedReason ?? (pause ? null : resumeIssue);
  const act = (action: PendingReviewAction) =>
    store.act(draft.id, action, availableWorkstreamIds, capturedTextRetained);
  const showDraftActions = (view?.hasChanges ?? false) || ownsEdit;
  const readonly = unavailable || textFree || !view?.canType;
  const routing = routingStateLabel(draft.routing_state, draft.routing_target, draft.dependencies);
  const legacyRouting = sendOptions?.kind === "unsupported";
  const sendDestination = displayText(
    legacyRouting && workstreamId === null ? draft.routing_target : selectedWorkstream?.name,
    "",
  );
  const routingDetail =
    !legacyRouting && draft.routing_state === "owner_required"
      ? null
      : !legacyRouting && draft.routing_state === "proposed"
        ? "The proposed destination is used when it sends."
        : routing.detail;
  return (
    <PromptDetail
      title={destination}
      status={
        !legacyRouting && status.explanation === NEEDS_DESTINATION
          ? { ...status, explanation: "It can't send until it has a destination." }
          : status
      }
      meta={
        <span>
          Voice · captured {item.time === null ? "time not reported" : formatTime(item.time)}
        </span>
      }
      progress={
        <PromptProgress
          label={`Progress for prompt to ${destination}`}
          steps={promptProgressSteps({ ...item, draft }, null, status)}
          formatTime={formatTime}
        />
      }
      actions={
        terminal ? null : (
          <PromptActions
            destructive={
              <PromptAction
                label={`Delete prompt to ${destination} before send`}
                variant="destructive-outline"
                reason={blockedReason}
                reasonId={reasonId}
                onClick={() => act("delete")}
              >
                Delete before send
              </PromptAction>
            }
          >
            <PromptAction
              label={`${pause ? "Pause" : "Resume"} prompt to ${destination}`}
              reason={pauseReason}
              reasonId={pauseReason === blockedReason ? reasonId : resumeReasonId}
              onClick={() => act(pause ? "pause" : "play")}
            >
              {pause ? "Pause" : "Resume"}
            </PromptAction>
            {showDraftActions && (editing || view?.needsSave) ? (
              <PromptAction
                label={`Save prompt to ${destination} and stay paused`}
                reason={saveReason}
                reasonId={saveReason === blockedReason ? reasonId : sendReasonId}
                onClick={() => act("edit-save")}
              >
                Save · stay paused
              </PromptAction>
            ) : null}
            <PromptAction
              label={sendDestination ? `Send now to ${sendDestination}` : "Send now"}
              variant="default"
              reason={sendReason}
              reasonId={sendReason === blockedReason ? reasonId : sendReasonId}
              onClick={() => act("send-now")}
            >
              Send now
            </PromptAction>
          </PromptActions>
        )
      }
      actionStatus={
        <>
          {view?.outcome ? <p role="status">{view.outcome}</p> : null}
          {blockedReason ? <p id={reasonId}>{blockedReason}</p> : null}
          {pauseReason && pauseReason !== blockedReason ? (
            <p id={resumeReasonId}>{pauseReason}</p>
          ) : null}
          {sendReason && sendReason !== blockedReason && !terminal ? (
            <p id={sendReasonId}>{sendReason}</p>
          ) : null}
          {probeEnabled && destinationIssue && !saveReason && sendOptions?.kind !== "checking" ? (
            <Button size="sm" variant="outline" onClick={() => store.checkSendOptions(draftId)}>
              Check send options again
            </Button>
          ) : null}
          {view?.retained || view?.error ? (
            <div className="space-y-1">
              {view.retained ? (
                <p>Outside the latest Pending sample. Your local work is preserved.</p>
              ) : null}
              {view.error ? <p role="alert">{view.error}</p> : null}
              <Button
                size="sm"
                variant="outline"
                hidden={view.gone}
                aria-disabled={view.busy || unavailable || undefined}
                onClick={() => {
                  if (!view.busy && !unavailable) {
                    store.reconcile(draftId);
                    if (probeEnabled) store.checkSendOptions(draftId);
                  }
                }}
              >
                Check current state
              </Button>
            </div>
          ) : null}
          {terminal && showDraftActions ? (
            <p>This prompt has ended. You can copy your draft before discarding it.</p>
          ) : null}
          {showDraftActions ? (
            <PromptAction
              label={`Discard local changes to prompt to ${destination}`}
              reason={view?.ownsEdit ? blockedReason : view?.busy ? "Working…" : null}
              reasonId={reasonId}
              onClick={() => act("edit-cancel")}
            >
              Discard local changes
            </PromptAction>
          ) : null}
        </>
      }
      routing={
        <PromptDisclosure summary="Routing details" onToggle={setRoutingOpen}>
          <p className="text-foreground">{routing.label}</p>
          {routingDetail ? <p>{routingDetail}</p> : null}
          {draft.routing_target ? (
            <p>Proposed destination: {displayText(draft.routing_target, "Not reported")}</p>
          ) : null}
          {(draft.dependencies ?? []).length > 0 ? (
            <ul className="m-0 list-none space-y-1 p-0" aria-label="Earlier prompts this waits on">
              {(draft.dependencies ?? []).map((id) => (
                <li key={id} className="flex flex-wrap items-center gap-2">
                  <bdi className="wrap-anywhere">{displayText(id, "Unnamed prompt")}</bdi>
                  {dependencyPresent(id) ? (
                    <Button size="xs" variant="ghost" onClick={() => onSelectDependency(id)}>
                      Show
                    </Button>
                  ) : (
                    <span>Not in this sample</span>
                  )}
                </li>
              ))}
            </ul>
          ) : null}
          <p>The voice source verifies the receiving thread when you send.</p>
          {routingOpen ? (
            <RoutingDiagnostics
              draftId={draft.id}
              currentRevision={draft.revision}
              fetchDiagnostics={fetchDiagnostics}
              textRetained={capturedTextRetained}
            />
          ) : null}
        </PromptDisclosure>
      }
      evidence={
        <PromptEvidence
          item={{ ...item, draft }}
          formatTime={formatTime}
          workstreamName={(id) => id}
        />
      }
    >
      <div className="space-y-3">
        <div className="space-y-1">
          <label htmlFor={promptId} className="text-sm font-medium">
            Prompt text
          </label>
          <Textarea
            id={promptId}
            aria-label={`Prompt text to ${destination}`}
            value={text}
            placeholder={
              draft.text === null ? "Captured text unavailable" : "Uses captured text when empty"
            }
            readOnly={readonly}
            rows={4}
            maxLength={VOICE_REVIEW_TEXT_LIMIT}
            onChange={(event) => store.setText(draft.id, event.target.value, capturedTextRetained)}
          />
        </div>
        <div className="space-y-1">
          <label htmlFor={instructionsId} className="text-sm font-medium">
            Additional instructions{" "}
            <span className="font-normal text-muted-foreground">(optional)</span>
          </label>
          <Textarea
            id={instructionsId}
            value={textFree ? "" : (instructions ?? "")}
            readOnly={readonly}
            rows={2}
            maxLength={VOICE_REVIEW_TEXT_LIMIT}
            onChange={(event) =>
              store.setInstructions(draft.id, event.target.value, capturedTextRetained)
            }
          />
        </div>
        <div className="space-y-1">
          <label htmlFor={workstreamPickerId} className="text-sm font-medium">
            Workstream <span className="font-normal text-muted-foreground">(optional)</span>
          </label>
          <Select
            value={workstreamId ?? ""}
            disabled={readonly || (workstreamId === null && sendOptions?.kind !== "available")}
            onValueChange={(value) => {
              if (value === "") store.setWorkstream(draftId, null);
              else if (value !== null && availableWorkstreamIds.has(value))
                store.setWorkstream(draftId, value);
            }}
          >
            <SelectTrigger id={workstreamPickerId}>
              <SelectValue>
                {workstreamId === null
                  ? "No Workstream"
                  : (selectedWorkstream?.name ?? "Selected Workstream unavailable")}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="">No Workstream</SelectItem>
              {workstreams.map((workstream) => (
                <SelectItem key={workstream.id} value={workstream.id}>
                  {workstream.name}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      </div>
    </PromptDetail>
  );
}

export interface VoiceReviewMetadata {
  readonly recent: VoiceReviewRecentList | null;
  readonly registry: ThreadRegistryComposedSnapshot | null;
  readonly workstreams: ThreadRegistryWorkstreams | null;
  /** The last recent-prompts read failed; `recent` is the previous observation, if any. */
  readonly recentFailed: boolean;
  /** The thread registry or workstream label read failed. Only corrections depend on these. */
  readonly labelsFailed: boolean;
  /** The prompt source refused that read (forbidden, missing route): a lasting permission state. */
  readonly labelsRefused: boolean;
  readonly refresh: () => Promise<void>;
  /** Reads recent prompts now and briefly after a release, so its delivery shows promptly. */
  readonly followRelease: () => Promise<void>;
  readonly review: ReturnType<typeof useVoiceReview>["review"];
}

interface RecentObservation {
  readonly value: VoiceReviewRecentList;
  /** Monotonic time at the start of the read, so its latency cannot extend retention. */
  readonly startedAt: number;
}

function recentDeadline(entry: VoiceReviewRecentEntry, { value, startedAt }: RecentObservation) {
  return draftTextDeadline(entry.draft, startedAt, value.server_now);
}

function expireRecent(observation: RecentObservation, now: number): RecentObservation {
  let changed = false;
  const entries = observation.value.entries.map((entry) => {
    const deadline = recentDeadline(entry, observation);
    const { draft } = entry;
    const state =
      draft.state === "deleted" || draft.state === "expired"
        ? draft.state
        : entry.text_state !== "available"
          ? entry.text_state
          : deadline === -Infinity || entry.text === null
            ? "unavailable"
            : now >= deadline
              ? "expired"
              : "available";
    if (state === "available") return entry;
    const { direct_delivery_receipts: direct, ...retained } = entry;
    const readyLinks = entry.queue_delivery_links?.status === "ready";
    if (
      !readyLinks &&
      direct === undefined &&
      state === entry.text_state &&
      entry.text === null &&
      entry.original_source_text === null &&
      entry.text_origin === null &&
      draft.text === null
    )
      return entry;
    changed = true;
    return {
      ...retained,
      draft: { ...draft, text: null },
      text: null,
      original_source_text: null,
      text_origin: null,
      text_state: state,
      ...(readyLinks
        ? { queue_delivery_links: null, queue_delivery_omission: "text_retention" as const }
        : {}),
    };
  });
  return changed ? { ...observation, value: { ...observation.value, entries } } : observation;
}

const dispatcherDeliveryFailure = {
  no_dispatcher_reachable: msg("Connect to a Dispatcher host before sending again."),
  dispatcher_needs_reset: msg("Reset the Dispatcher slot before sending again."),
  dispatcher_needs_checkout: msg("Restore the Dispatcher checkout before sending again."),
  dispatcher_needs_setup: msg("Finish setting up the Dispatcher before sending again."),
  upload_failed_before_send: msg(
    "An upload failed before the message was sent. Check the prompt before sending again.",
  ),
  dispatch_rejected: msg(
    "The Dispatcher rejected the message. Check the Dispatcher thread before sending again.",
  ),
  dispatch_outcome_unknown: msg(
    "Check the Dispatcher thread for your message before sending again.",
  ),
} satisfies Record<NonNullable<VoiceReviewDirectDeliveryReceipt["failureCategory"]>, string>;

export function VoiceDispatcherDeliveries({
  receipts,
}: {
  readonly receipts: readonly VoiceReviewDirectDeliveryReceipt[];
}) {
  const gt = useGT();
  const messages = useMessages();
  if (receipts.length === 0) return null;
  const distinct = new Map(receipts.map((receipt) => [JSON.stringify(receipt), receipt]));
  return (
    <section aria-label={gt`Dispatcher delivery`} className="space-y-2 text-sm">
      {[...distinct].map(([key, receipt]) => {
        const { environmentId, threadId, commandId, messageId, failureCategory } = receipt;
        return (
          <div key={key} className="space-y-1 rounded-md border p-3">
            <p className="font-medium">
              {failureCategory == null
                ? gt`Dispatcher accepted the message`
                : failureCategory === "dispatch_outcome_unknown"
                  ? gt`Dispatcher delivery outcome unknown`
                  : gt`Dispatcher delivery blocked`}
            </p>
            {failureCategory != null ? (
              <p>{messages(dispatcherDeliveryFailure[failureCategory])}</p>
            ) : null}
            {environmentId && threadId ? (
              <Button
                size="xs"
                variant="outline"
                render={<a href={threadHref(EnvironmentId.make(environmentId), threadId)} />}
              >
                <T>Open Dispatcher thread</T>
              </Button>
            ) : null}
            <PromptDisclosure summary={gt`Delivery receipt`}>
              <dl className="grid grid-cols-[auto_1fr] gap-x-2 wrap-anywhere">
                {environmentId ? (
                  <>
                    <dt>
                      <T>Environment</T>
                    </dt>
                    <dd>{environmentId}</dd>
                  </>
                ) : null}
                {threadId ? (
                  <>
                    <dt>
                      <T>Thread</T>
                    </dt>
                    <dd>{threadId}</dd>
                  </>
                ) : null}
                {commandId ? (
                  <>
                    <dt>
                      <T>Command</T>
                    </dt>
                    <dd>{commandId}</dd>
                  </>
                ) : null}
                {messageId ? (
                  <>
                    <dt>
                      <T>Message</T>
                    </dt>
                    <dd>{messageId}</dd>
                  </>
                ) : null}
                {failureCategory == null ? (
                  <>
                    <dt>
                      <T>Accepted sequence</T>
                    </dt>
                    <dd>{receipt.acceptedSequence}</dd>
                  </>
                ) : (
                  <>
                    <dt>
                      <T>Failure category</T>
                    </dt>
                    <dd>{failureCategory}</dd>
                  </>
                )}
              </dl>
            </PromptDisclosure>
          </div>
        );
      })}
    </section>
  );
}

/** Leaves a disabled view's reads alone. */
const notSubscribed = () => () => undefined;

/**
 * Recent prompts and labels, each on its own shared read so a slow or refused registry never
 * delays recent prompts. Labels keep their last good value; a reopened view starts from the last
 * recent read. `refresh()` resolves once reads started after the call have applied.
 */
export function useVoiceReviewMetadata(
  environmentId: EnvironmentId,
  enabled: boolean,
): VoiceReviewMetadata {
  const voice = useVoiceReview(environmentId);
  const { review } = voice;
  const reads = usePromptReads(voice);
  const [observation, setObservation] = useState<RecentObservation | null>(null);
  const [recentFailed, setRecentFailed] = useState(false);
  const registryRead = useSyncExternalStore(
    enabled ? reads.registry.subscribe : notSubscribed,
    reads.registry.getSnapshot,
    reads.registry.getSnapshot,
  );
  const labelsRead = useSyncExternalStore(
    enabled ? reads.workstreams.subscribe : notSubscribed,
    reads.workstreams.getSnapshot,
    reads.workstreams.getSnapshot,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Project each recent read into this view's retention-aware observation as it arrives.
  useEffect(() => {
    if (!enabled) return;
    const lane = reads.recent;
    let applied: unknown = null;
    const apply = () => {
      const { observation: read, failure } = lane.getSnapshot();
      setRecentFailed(failure !== null);
      if (read === null) {
        applied = null;
        setObservation(null);
        return;
      }
      if (read === applied) return;
      applied = read;
      setObservation((previous) =>
        expireRecent(
          {
            value: read.value,
            startedAt:
              previous && Date.parse(read.value.server_now) <= Date.parse(previous.value.server_now)
                ? previous.startedAt
                : read.startedAt,
          },
          performance.now(),
        ),
      );
    };
    const stop = lane.subscribe(apply);
    apply();
    return stop;
  }, [enabled, reads.recent]);
  const refresh = () =>
    Promise.all([
      reads.recent.refresh(),
      reads.registry.refresh(),
      reads.workstreams.refresh(),
    ]).then(() => undefined);
  const followRelease = () => reads.followRelease();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Expire the cached projection independently of polling, including when a hidden page returns.
  useEffect(() => {
    if (!enabled || observation === null) return;
    let timer: number | undefined;
    const expire = () => {
      window.clearTimeout(timer);
      const now = performance.now();
      setObservation((current) => (current === null ? null : expireRecent(current, now)));
      let next = Infinity;
      for (const entry of observation.value.entries) {
        if (entry.text_state !== "available") continue;
        const deadline = recentDeadline(entry, observation);
        if (deadline > now) next = Math.min(next, deadline);
      }
      if (Number.isFinite(next))
        timer = window.setTimeout(expire, Math.min(next - now, 2_147_483_647));
    };
    expire();
    document.addEventListener("visibilitychange", expire);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", expire);
    };
  }, [enabled, observation]);
  return {
    recent: enabled ? (observation?.value ?? null) : null,
    registry: registryRead.observation?.value ?? null,
    workstreams: labelsRead.observation?.value ?? null,
    recentFailed,
    labelsFailed: registryRead.failure !== null || labelsRead.failure !== null,
    labelsRefused:
      registryRead.failure?.kind === "refused" || labelsRead.failure?.kind === "refused",
    refresh,
    followRelease,
    review,
  };
}
