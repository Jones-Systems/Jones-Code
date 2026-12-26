// oxlint-disable effecttsgo/global-timers -- Review controller backoff runs in the client, outside an Effect runtime.
import { mSource, msg } from "gt-i18n";
import type {
  RemoteAdmissionEvaluation,
  RemoteAdmissionRecord,
} from "@t3tools/contracts/jones/remoteAdmission";
import type { RemoteAdmissionDecision } from "@t3tools/contracts/jones/remoteAdmissionHttp";
import type {
  RemoteAdmissionDispatchResult,
  RemoteAdmissionLaunchDiagnosis,
  RemoteAdmissionLaunchResult,
} from "@t3tools/contracts/jones/remoteAdmissionReview";

const CONFLICT_ERROR = mSource(
  msg("State changed elsewhere. Review the exact current binding before deciding."),
);
const UNKNOWN_OUTCOME_ERROR = mSource(
  msg("Outcome unknown. Do not repeat this action; refresh its exact binding."),
);
const FEED_UNAVAILABLE_ERROR = mSource(
  msg("Receiver result updates are unavailable. Refresh Requests for current evidence."),
);

export type Duration = 3600 | 86400 | 172800 | 259200 | 604800;
export type View = "current" | "blocked" | "done" | "unresolved" | "inflight" | "access";
export interface Counts {
  currentHeldAdmissions: number;
  blockedHeldAdmissions: number;
  heldAdmissions: number;
  inFlightAdmissions: number;
  failedAdmissions: number;
  unresolvedAdmissions: number;
  activeAccessScopes: number;
  activeThreads: number;
}
export interface Access {
  id: string;
  generation: number;
  state: "pending" | "active" | "revoked";
  title: string;
  origin: string;
  destinationThreadId: string | null;
  expiresAt: string;
}
export interface Item {
  record: RemoteAdmissionRecord;
  attempt: string;
  blocked: boolean;
  accessId: string | null;
  grantEligible: boolean;
  /**
   * `created` and `not_created` are launch-only. `succeeded` is a classified non-launch
   * dispatch; `failed` and `unknown` come from either kind of evidence.
   */
  outcome: "awaiting" | "created" | "succeeded" | "failed" | "unknown" | "not_created" | null;
  availability: "available" | "unknown" | "deleted";
  threadId: string | null;
  messageStage: string | null;
  reason: string | null;
  canRetry: boolean;
  canRecheck: boolean;
  launchResult?: RemoteAdmissionLaunchResult | null;
  originalLaunchResult?: RemoteAdmissionLaunchResult | null;
  /** Classified outcome of a dispatched non-launch request; absent from older receivers. */
  dispatchResult?: RemoteAdmissionDispatchResult | null;
  /** Why current evidence still cannot classify a dispatched launch; absent when none applies. */
  launchDiagnosis?: RemoteAdmissionLaunchDiagnosis | null;
  /** The receiver's stored screening verdict; absent when screening gave none. */
  evaluator?: RemoteAdmissionEvaluation | null;
}
/** A launch's own creation evidence, as opposed to another operation's dispatch result. */
export const isLaunchResultItem = (item: Item) =>
  Boolean(item.launchResult) || item.record.envelope.operation === "t3_thread_launch";
/**
 * The one Request view that holds this item, mirroring the receiver's disjoint tab rules.
 * Returns `null` when no tab can be derived, such as for a dispatched non-launch request
 * whose receiver reported no dispatch result (older receivers), where its
 * tab depends on a stored outcome this item does not carry.
 */
export function itemHomeView(item: Item): Exclude<View, "access"> | null {
  switch (item.record.status) {
    case "held":
      return item.blocked ? "blocked" : "current";
    case "evaluating":
    case "passed":
    case "approved":
    case "dispatching":
      return "inflight";
    case "denied":
    case "cancelled":
      return "done";
    case "dispatched": {
      if (item.launchResult) return item.launchResult.outcome === "unknown" ? "unresolved" : "done";
      if (isLaunchResultItem(item)) return "unresolved";
      if (!item.dispatchResult) return null;
      return item.dispatchResult.outcome === "unknown" ? "unresolved" : "done";
    }
    default:
      return null;
  }
}
export interface Page {
  revision: string;
  policyRevision: string;
  counts: Counts;
  records: readonly Item[];
  access: readonly Access[];
  nextCursor: string | null;
  recordCount: number;
  diagnostics?: readonly {
    id: string;
    reason: string;
    repeats: number;
    requestId: string | null;
  }[];
  diagnosticCounts?: { logicalEvents: number; repeatArrivals: number; summaryRows: number };
}
/** What the owner's last Recheck of one exact request said when it stayed inconclusive. */
export interface RecheckNotice {
  /** The attempt the diagnosis describes; a different attempt makes it stale. */
  attempt: string;
  diagnosis: RemoteAdmissionLaunchDiagnosis | null;
}
const withoutNotice = (notices: Readonly<Record<string, RecheckNotice>>, key: string) =>
  Object.fromEntries(Object.entries(notices).filter(([noticeKey]) => noticeKey !== key));
export interface Capabilities {
  canDecide: boolean;
  features: ReadonlySet<
    | "reviewV2"
    | "grants"
    | "conflicts"
    | "changeFeed"
    | "grantRestore"
    | "blockedAudit"
    | "blockedReview"
    | "history"
    | "launchRetry"
    | "recoveredResult"
    | "managedAccess"
  >;
  /** Whether the receiver screens incoming requests. Absent when it did not say, which is not "off". */
  screening?: "on" | "off" | "unread";
}
export type Mutation =
  | { action: "decide"; input: RemoteAdmissionDecision & { grant?: { durationSeconds: Duration } } }
  | {
      action: "update" | "revoke" | "restore";
      id: string;
      expectedGeneration: number;
      durationSeconds?: Duration;
      commandId: string;
    }
  | {
      action: "retry" | "recheck";
      id: string;
      bindingDigest: string;
      commandId: string;
      durationSeconds?: Duration;
    };
export interface MutationResult {
  item?: Item;
  access?: Access;
  /** Set when a Recheck completed without a conclusive result. It is not an error. */
  inconclusiveRecheck?: { diagnosis: RemoteAdmissionLaunchDiagnosis | null };
}
export interface ChangeBatch {
  cursor: string;
  revision: string;
  results: readonly Item[];
}
/** Adapter over canonical owner HTTP contracts; no parallel wire schema or authority cache. */
export interface ReviewClient {
  capabilities(): Promise<Capabilities>;
  page(view: View, cursor?: string): Promise<Page>;
  lookup(id: string, bindingDigest?: string): Promise<Item>;
  lookupAccess(id: string): Promise<Access>;
  lookupRestore?(predecessorId: string, originalCommandId: string): Promise<Access>;
  mutate(input: Mutation): Promise<MutationResult>;
  head(): Promise<string>;
  changes(after: string, signal: AbortSignal): Promise<ChangeBatch>;
}
export const bindingKey = (item: Pick<RemoteAdmissionRecord, "id" | "bindingDigest">) =>
  JSON.stringify([item.id, item.bindingDigest]);
type RequestBinding = { id: string; digest?: string };
const matchesRequest = (item: Item, { id, digest }: RequestBinding) =>
  item.record.id === id && (digest === undefined || item.record.bindingDigest === digest);
export const attentionKey = (receiver: string, item: Item) =>
  JSON.stringify([receiver, item.record.id, item.record.bindingDigest, item.attempt]);
export interface AttentionSnapshot {
  cursor: string | null;
  results: readonly Item[];
  uncertainAccess?: readonly {
    id: string;
    action: string;
    generation: number;
    restoreCommandId?: string;
  }[];
}
export interface AttentionPersistence {
  read(): AttentionSnapshot | null;
  write(value: AttentionSnapshot): void;
}
export interface ReviewState {
  capabilities: Capabilities | null;
  authorityRevision: number;
  view: View;
  page: Page | null;
  policyRevision: string | null;
  loading: boolean;
  error: string | null;
  pending: ReadonlySet<string>;
  uncertain: ReadonlySet<string>;
  /** Inconclusive Recheck explanations by exact binding key; they never lock the action. */
  recheckNotices: Readonly<Record<string, RecheckNotice>>;
  /** Latest observed non-held items by exact binding key, so pinned rows show real outcomes. */
  resolvedItems: Readonly<Record<string, Item>>;
  results: readonly Item[];
  policyBarrier: boolean;
  loadFailed: boolean;
  incoming: readonly Item[];
  currentHeldCount: number;
  selectedItem: Item | null;
  unavailableItem: RequestBinding | null;
  selectedAccess: Access | null;
  selectedAccessFromId: string | null;
  accessSelectionRevision: number;
}
export interface BulkDecisionResult {
  readonly succeeded: number;
  readonly skipped: number;
  readonly failed: number;
}
export interface ClearOlderResult extends BulkDecisionResult {
  readonly matched: number;
  /** Not every held request could be read, so older ones may remain. */
  readonly incomplete: boolean;
}
const MAX_RESOLVED_ITEMS = 64;

const isTerminalOutcome = (outcome: Item["outcome"]) =>
  outcome === "succeeded" ||
  outcome === "created" ||
  outcome === "failed" ||
  outcome === "not_created";

function shouldReplaceObservedItem(existing: Item | undefined, incoming: Item) {
  if (!existing) return true;
  if (incoming.record.updatedAt < existing.record.updatedAt) return false;
  if (
    incoming.record.updatedAt === existing.record.updatedAt &&
    isTerminalOutcome(existing.outcome) &&
    (incoming.outcome === null || incoming.outcome === "awaiting")
  ) {
    return false;
  }
  return true;
}

function rememberResolved(
  current: Readonly<Record<string, Item>>,
  items: readonly Item[],
): Readonly<Record<string, Item>> {
  let next: Record<string, Item> | null = null;
  for (const item of items) {
    if (item.record.status === "held") continue;
    const key = bindingKey(item.record);
    const base = next ?? current;
    if (!shouldReplaceObservedItem(base[key], item)) continue;
    if (!next) next = { ...current };
    delete next[key];
    next[key] = item;
  }
  if (!next) return current;
  const keys = Object.keys(next);
  if (keys.length > MAX_RESOLVED_ITEMS) {
    for (const key of keys.slice(0, keys.length - MAX_RESOLVED_ITEMS)) {
      delete next[key];
    }
  }
  return next;
}

function forgetResolved(
  current: Readonly<Record<string, Item>>,
  matches: (item: Item) => boolean,
): Readonly<Record<string, Item>> {
  let changed = false;
  const next: Record<string, Item> = {};
  for (const [key, item] of Object.entries(current)) {
    if (matches(item)) {
      changed = true;
      continue;
    }
    next[key] = item;
  }
  return changed ? next : current;
}

function waitForAbortOrDelay(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
export function createReviewController(
  client: ReviewClient,
  options?: { readonly feedRetryBaseMs?: number; readonly feedRetryMaxMs?: number },
) {
  const feedRetryBaseMs = options?.feedRetryBaseMs ?? 2_000;
  const feedRetryMaxMs = options?.feedRetryMaxMs ?? 30_000;
  let state: ReviewState = {
    capabilities: null,
    authorityRevision: 0,
    view: "current",
    page: null,
    policyRevision: null,
    loading: false,
    error: null,
    pending: new Set(),
    uncertain: new Set(),
    recheckNotices: {},
    resolvedItems: {},
    results: [],
    policyBarrier: false,
    loadFailed: false,
    incoming: [],
    currentHeldCount: 0,
    selectedItem: null,
    unavailableItem: null,
    selectedAccess: null,
    selectedAccessFromId: null,
    accessSelectionRevision: 0,
  };
  let readOrdinal = 0;
  let pageReadEpoch = 0;
  let latestPageItems: readonly Item[] = [];
  let mutationEpoch = 0;
  let policyWriting = false;
  let cursor: string | null = null;
  let persistence: AttentionPersistence | null = null;
  const unknownAccess = new Map<
    string,
    { action: string; generation: number; restoreCommandId?: string }
  >();
  const conflictedAccess = new Set<string>();
  let accessReadOrdinal = 0;
  let requestReadOrdinal = 0;
  let feed: AbortController | null = null;
  const committed = new Map<string, Item>();
  const listeners = new Set<() => void>();
  const publish = (patch: Partial<ReviewState>) => {
    state = { ...state, ...patch };
    for (const notify of listeners) notify();
  };
  const stopResults = () => {
    const owner = feed;
    feed = null;
    owner?.abort();
  };
  const clearAuthorizedReadback = (capabilities: Capabilities | null) => {
    stopResults();
    ++readOrdinal;
    ++requestReadOrdinal;
    ++accessReadOrdinal;
    latestPageItems = [];
    publish({
      capabilities,
      authorityRevision: state.authorityRevision + 1,
      page: null,
      policyRevision: null,
      selectedItem: null,
      unavailableItem: null,
      selectedAccess: null,
      selectedAccessFromId: null,
      incoming: [],
      recheckNotices: {},
      resolvedItems: {},
      currentHeldCount: 0,
      loading: false,
      loadFailed: capabilities !== null,
      error: capabilities ? "Owner access is required to review requests." : null,
    });
  };
  const observeCapabilities = (capabilities: Capabilities) => {
    if (capabilities.canDecide) publish({ capabilities });
    else clearAuthorizedReadback(capabilities);
  };
  const persistAttention = () =>
    persistence?.write({
      cursor,
      results: state.results,
      uncertainAccess: [...unknownAccess].map(([id, value]) => ({ id, ...value })),
    });
  const acceptItem = (item: Item) => {
    const key = bindingKey(item.record);
    const uncertain = new Set(state.uncertain);
    if (item.record.status !== "held") uncertain.delete(key);
    // A diagnosis explains one attempt's evidence; new evidence makes it stale.
    const notice = state.recheckNotices[key];
    const page = state.page;
    publish({
      uncertain,
      resolvedItems: rememberResolved(state.resolvedItems, [item]),
      ...(notice && notice.attempt !== item.attempt
        ? { recheckNotices: withoutNotice(state.recheckNotices, key) }
        : {}),
      ...(state.selectedItem && bindingKey(state.selectedItem.record) === bindingKey(item.record)
        ? { selectedItem: item }
        : {}),
      ...(state.unavailableItem && matchesRequest(item, state.unavailableItem)
        ? { unavailableItem: null }
        : {}),
      incoming: state.incoming.map((old) =>
        bindingKey(old.record) === bindingKey(item.record) ? item : old,
      ),
      ...(page
        ? {
            page: {
              ...page,
              records: page.records.map((old) =>
                bindingKey(old.record) === bindingKey(item.record) ? item : old,
              ),
            },
          }
        : {}),
    });
  };
  const acceptAccess = (access: Access, fromId = access.id) => {
    const replace = (entries: readonly Access[]) =>
      entries.map((entry) => (entry.id === access.id || entry.id === fromId ? access : entry));
    publish({
      selectedAccess: access,
      selectedAccessFromId: fromId,
      accessSelectionRevision: state.accessSelectionRevision + 1,
      ...(state.page
        ? {
            page: {
              ...state.page,
              access:
                state.view === "access" &&
                !state.page.access.some((entry) => entry.id === access.id || entry.id === fromId)
                  ? [...state.page.access, access]
                  : replace(state.page.access),
            },
          }
        : {}),
    });
  };
  const observePageItems = (items: readonly Item[]) => {
    latestPageItems = items;
    ++pageReadEpoch;
    const selectedKey = state.selectedItem && bindingKey(state.selectedItem.record);
    const selectedItem = items.find((item) => bindingKey(item.record) === selectedKey);
    const unavailable = state.unavailableItem;
    return {
      ...(selectedItem ? { selectedItem } : {}),
      ...(unavailable && items.some((item) => matchesRequest(item, unavailable))
        ? { unavailableItem: null }
        : {}),
    };
  };
  const lookupAccess = async (id: string) => {
    const ordinal = ++accessReadOrdinal;
    const epoch = mutationEpoch;
    const unknown = unknownAccess.get(id);
    const restoreReadback =
      unknown?.action === "restore" && unknown.restoreCommandId && client.lookupRestore;
    const access = restoreReadback
      ? await client.lookupRestore!(id, unknown!.restoreCommandId!)
      : await client.lookupAccess(id);
    if (!restoreReadback && access.id !== id) throw new Error("Access binding mismatch");
    if (restoreReadback && access.id === id) throw new Error("Restore successor unavailable");
    if (ordinal !== accessReadOrdinal || epoch !== mutationEpoch) return;
    acceptAccess(access, id);
    // Reading an original command's successor observes its current state; it never restores again.
    if (
      restoreReadback ||
      conflictedAccess.has(id) ||
      (unknown && unknown.action !== "restore" && access.generation > unknown.generation)
    ) {
      conflictedAccess.delete(id);
      unknownAccess.delete(id);
      const uncertain = new Set(state.uncertain);
      uncertain.delete(`access:${id}`);
      publish({ uncertain });
      persistAttention();
    }
  };
  /**
   * Reads the older pages that were open again, so a refresh neither drops them nor leaves them
   * outdated. A page that fails or belongs to a newer history keeps only the first page.
   */
  const rereadOlder = async (view: View, first: Page, opened: Page): Promise<Page> => {
    const size = (page: Page) => page.records.length + page.access.length;
    const ordinal = readOrdinal;
    let page = first;
    while (page.nextCursor && size(page) < size(opened) && ordinal === readOrdinal) {
      const next = await client.page(view, page.nextCursor).catch(() => null);
      if (next?.revision !== first.revision || next.nextCursor === page.nextCursor) return first;
      page = {
        ...next,
        records: [...page.records, ...next.records],
        access: [...page.access, ...next.access],
      };
    }
    return page;
  };
  const load = async (view = state.view, older = false) => {
    if (state.pending.size > 0 || policyWriting) return;
    const previous = state.view === view ? state.page : null;
    if (older && !previous?.nextCursor) return;
    const ordinal = ++readOrdinal;
    const epoch = mutationEpoch;
    publish({ loading: true, error: null, view, page: previous });
    try {
      const capabilities = await client.capabilities();
      if (ordinal !== readOrdinal || epoch !== mutationEpoch) return;
      observeCapabilities(capabilities);
      if (!capabilities.canDecide) return;
      const first = await client.page(
        view,
        older && previous?.nextCursor ? previous.nextCursor : undefined,
      );
      const page = older || !previous ? first : await rereadOlder(view, first, previous);
      if (ordinal !== readOrdinal || epoch !== mutationEpoch) return;
      if (older && previous && previous.revision !== page.revision) {
        publish({ error: "Request history changed. Refresh to load a consistent page." });
        return;
      }
      const observed = page.records.map((item) => {
        const prior = committed.get(bindingKey(item.record));
        return prior &&
          item.record.status === "held" &&
          !item.blocked &&
          item.record.updatedAt <= prior.record.updatedAt
          ? prior
          : item;
      });
      const uncertain = new Set(state.uncertain);
      for (const item of observed)
        if (item.record.status !== "held") uncertain.delete(bindingKey(item.record));
      const records =
        older && previous
          ? [
              ...previous.records,
              ...observed.filter(
                (item) =>
                  !previous.records.some(
                    (old) => bindingKey(old.record) === bindingKey(item.record),
                  ),
              ),
            ]
          : [...observed];
      const access =
        older && previous
          ? [
              ...previous.access,
              ...page.access.filter((entry) => !previous.access.some((old) => old.id === entry.id)),
            ]
          : page.access;
      const refreshedAccess = page.access.find((entry) => entry.id === state.selectedAccess?.id);
      if (
        refreshedAccess &&
        state.selectedAccess &&
        (refreshedAccess.generation > state.selectedAccess.generation ||
          refreshedAccess.state !== state.selectedAccess.state)
      )
        acceptAccess(refreshedAccess);
      publish({
        ...observePageItems(observed),
        page: { ...page, records, access },
        policyRevision: page.policyRevision,
        uncertain,
        resolvedItems: rememberResolved(state.resolvedItems, observed),
        loadFailed: false,
        currentHeldCount: page.counts.currentHeldAdmissions,
        ...(view === "current" && !older
          ? {
              incoming: observed
                .slice(0, first.records.length)
                .filter((item) => !item.blocked && item.record.status === "held"),
            }
          : {}),
      });
    } catch {
      if (ordinal === readOrdinal)
        publish({
          // A failed read must not leave an old On or Off on screen.
          ...(state.capabilities
            ? { capabilities: { ...state.capabilities, screening: "unread" as const } }
            : {}),
          loadFailed: true,
          error: "Request review is unavailable for this session. Refresh server state.",
        });
    } finally {
      if (ordinal === readOrdinal) publish({ loading: false });
    }
  };
  const reconcileFeed = async (signal: AbortSignal) => {
    if (signal.aborted) return;
    await load();
    if (
      signal.aborted ||
      state.view === "current" ||
      state.loadFailed ||
      state.pending.size > 0 ||
      policyWriting
    )
      return;
    const ordinal = readOrdinal;
    const epoch = mutationEpoch;
    const attention = await client.page("current");
    if (signal.aborted || ordinal !== readOrdinal || epoch !== mutationEpoch) return;
    publish({
      ...observePageItems(attention.records),
      policyRevision: attention.policyRevision,
      incoming: attention.records.filter((item) => !item.blocked && item.record.status === "held"),
      currentHeldCount: attention.counts.currentHeldAdmissions,
    });
  };
  /**
   * The receiver refused this decision, so nothing is in doubt. Read back what changed; while the
   * request still waits, it stays open to another answer.
   */
  const readRefusedDecision = async (id: string, bindingDigest: string) => {
    const current = await client.lookup(id, bindingDigest).catch(() => null);
    if (!current || bindingKey(current.record) !== bindingKey({ id, bindingDigest })) return true;
    acceptItem(current);
    return current.record.status === "held";
  };
  // A successful load clears the error, which would leave the refused press unexplained.
  const explainRefusal = () => {
    if (state.error === null) publish({ error: CONFLICT_ERROR });
  };
  const mutate = async (input: Mutation) => {
    let refused = false;
    const key =
      input.action === "decide"
        ? bindingKey(input.input)
        : input.action === "retry" || input.action === "recheck"
          ? bindingKey(input)
          : `access:${input.id}`;
    if (
      !state.capabilities?.canDecide ||
      state.loadFailed ||
      state.policyBarrier ||
      state.pending.has(key) ||
      state.uncertain.has(key)
    )
      return;
    if (input.action === "decide") {
      const item = [
        ...state.incoming,
        ...(state.page?.records ?? []),
        ...(state.selectedItem ? [state.selectedItem] : []),
      ].find((item) => bindingKey(item.record) === key);
      if (!item || item.record.status !== "held" || state.loadFailed) return;
      if (
        input.input.decision === "approve" &&
        item.record.envelope.receiverPolicy.revision !==
          (state.policyRevision ?? state.page?.policyRevision)
      )
        return;
      if (input.input.grant && (!item.grantEligible || !state.capabilities.features.has("grants")))
        return;
    }
    const required =
      input.action === "restore"
        ? "grantRestore"
        : input.action === "retry"
          ? "launchRetry"
          : input.action === "recheck"
            ? "recoveredResult"
            : input.action === "update" || input.action === "revoke"
              ? "grants"
              : "reviewV2";
    if (!state.capabilities.features.has(required)) return;
    ++mutationEpoch;
    publish({ pending: new Set([...state.pending, key]), error: null });
    if (input.action === "restore") {
      unknownAccess.set(input.id, {
        action: "restore",
        generation: input.expectedGeneration,
        restoreCommandId: input.commandId,
      });
      persistAttention();
    }
    try {
      const result = await client.mutate(input);
      if (result.item) {
        committed.set(bindingKey(result.item.record), result.item);
        acceptItem(result.item);
      }
      if (input.action === "recheck") {
        // Inconclusive evidence is a normal answer. It explains why the request is still
        // unresolved; it is neither an unknown mutation outcome nor a reason to lock Recheck.
        const others = withoutNotice(state.recheckNotices, key);
        publish({
          recheckNotices:
            result.inconclusiveRecheck && result.item
              ? {
                  ...others,
                  [key]: {
                    attempt: result.item.attempt,
                    diagnosis: result.inconclusiveRecheck.diagnosis,
                  },
                }
              : others,
        });
      }
      if (result.access) {
        acceptAccess(result.access, input.action === "decide" ? result.access.id : input.id);
        if (input.action === "restore") {
          unknownAccess.delete(input.id);
          persistAttention();
          const uncertain = new Set(state.uncertain);
          uncertain.delete(key);
          publish({ uncertain });
        }
      }
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "conflict"
      ) {
        publish({
          ...(input.action === "decide" ? {} : { uncertain: new Set([...state.uncertain, key]) }),
          error: CONFLICT_ERROR,
        });
        if (input.action === "update" || input.action === "revoke" || input.action === "restore") {
          unknownAccess.delete(input.id);
          persistAttention();
          conflictedAccess.add(input.id);
          publish({ accessSelectionRevision: state.accessSelectionRevision + 1 });
          const conflict = error as {
            current?: { grant?: Access | null; chainHead?: Access | null };
          };
          const current = conflict.current?.chainHead ?? conflict.current?.grant;
          if (current) {
            acceptAccess(current, input.id);
            conflictedAccess.delete(input.id);
            const uncertain = new Set(state.uncertain);
            uncertain.delete(key);
            publish({ uncertain });
          } else {
            await lookupAccess(input.id).catch(() => undefined);
          }
        }
        if (input.action === "decide")
          refused = await readRefusedDecision(input.input.id, input.input.bindingDigest);
      } else {
        if (input.action === "update" || input.action === "revoke" || input.action === "restore")
          unknownAccess.set(input.id, {
            action: input.action,
            generation: input.expectedGeneration,
            ...(input.action === "restore" ? { restoreCommandId: input.commandId } : {}),
          });
        persistAttention();
        // Neither omission nor a held snapshot proves a lost mutation had no effect.
        publish({
          uncertain: new Set([...state.uncertain, key]),
          error: "Outcome unknown. Do not repeat this action; refresh its exact binding.",
        });
      }
    } finally {
      const pending = new Set(state.pending);
      pending.delete(key);
      publish({ pending });
    }
    await load();
    if (refused) explainRefusal();
  };
  const decideMany = async (
    items: readonly Item[],
    decision: "approve" | "deny",
    duration?: Duration | "once",
  ): Promise<BulkDecisionResult> => {
    if (
      !state.capabilities?.canDecide ||
      !state.capabilities.features.has("reviewV2") ||
      state.loadFailed ||
      state.policyBarrier
    ) {
      return { succeeded: 0, skipped: items.length, failed: 0 };
    }
    const grantsSupported = state.capabilities.features.has("grants");
    const activePolicyRevision = state.policyRevision ?? state.page?.policyRevision ?? null;
    const seen = new Set<string>();
    const eligible: Item[] = [];
    let skipped = 0;
    for (const item of items) {
      const key = bindingKey(item.record);
      if (seen.has(key)) continue;
      seen.add(key);
      if (
        item.record.status !== "held" ||
        state.pending.has(key) ||
        state.uncertain.has(key) ||
        (decision === "approve" &&
          item.record.envelope.receiverPolicy.revision !== activePolicyRevision)
      ) {
        skipped += 1;
        continue;
      }
      eligible.push(item);
    }
    if (eligible.length === 0) {
      return { succeeded: 0, skipped, failed: 0 };
    }
    ++mutationEpoch;
    const keys = eligible.map((item) => bindingKey(item.record));
    publish({ pending: new Set([...state.pending, ...keys]), error: null });
    let succeeded = 0;
    let failed = 0;
    let refused = false;
    let nextIndex = 0;
    const concurrency = Math.min(4, eligible.length);
    const worker = async () => {
      while (nextIndex < eligible.length) {
        const index = nextIndex++;
        const item = eligible[index]!;
        const key = bindingKey(item.record);
        const grant =
          decision === "approve" &&
          duration !== undefined &&
          duration !== "once" &&
          grantsSupported &&
          item.grantEligible
            ? { durationSeconds: duration }
            : undefined;
        const input: Mutation = {
          action: "decide",
          input: {
            id: item.record.id,
            bindingDigest: item.record.bindingDigest,
            decision,
            ...(grant ? { grant } : {}),
          },
        };
        try {
          const result = await client.mutate(input);
          if (result.item) {
            committed.set(bindingKey(result.item.record), result.item);
            acceptItem(result.item);
          }
          if (result.access) {
            acceptAccess(result.access, result.access.id);
          }
          succeeded += 1;
        } catch (error) {
          failed += 1;
          if (
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === "conflict"
          ) {
            publish({ error: CONFLICT_ERROR });
            if (await readRefusedDecision(item.record.id, item.record.bindingDigest))
              refused = true;
          } else {
            publish({
              uncertain: new Set([...state.uncertain, key]),
              error: UNKNOWN_OUTCOME_ERROR,
            });
          }
        } finally {
          const pending = new Set(state.pending);
          pending.delete(key);
          publish({ pending });
        }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    await load();
    if (refused) explainRefusal();
    return { succeeded, skipped, failed };
  };
  const denyOlderThan = async (
    cutoffMs: number,
    view: "current" | "blocked" = "current",
  ): Promise<ClearOlderResult> => {
    if (
      !Number.isFinite(cutoffMs) ||
      !state.capabilities?.canDecide ||
      !state.capabilities.features.has("reviewV2") ||
      state.loadFailed ||
      state.policyBarrier
    ) {
      return { matched: 0, succeeded: 0, skipped: 0, failed: 0, incomplete: true };
    }
    const collected = new Map<string, Item>();
    let incomplete = true;
    let pageCursor: string | undefined;
    const maxPages = 25;
    for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
      let currentPage: Page;
      try {
        currentPage = await client.page(view, pageCursor);
      } catch {
        break;
      }
      for (const item of currentPage.records) {
        if (item.record.status !== "held") continue;
        const createdMs = Date.parse(item.record.createdAt);
        if (Number.isFinite(createdMs) && createdMs < cutoffMs) {
          collected.set(bindingKey(item.record), item);
        }
      }
      if (!currentPage.nextCursor) {
        incomplete = false;
        break;
      }
      if (currentPage.nextCursor === pageCursor) break;
      pageCursor = currentPage.nextCursor;
    }
    const targets = [...collected.values()];
    if (targets.length === 0) {
      return { matched: 0, succeeded: 0, skipped: 0, failed: 0, incomplete };
    }
    const result = await decideMany(targets, "deny");
    return { matched: targets.length, ...result, incomplete };
  };
  return {
    getSnapshot: () => state,
    subscribe: (notify: () => void) => {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    load,
    mutate,
    decideMany,
    denyOlderThan,
    lookupAccess,
    setAttentionPersistence(value: AttentionPersistence) {
      if (persistence) return;
      persistence = value;
      const retained = value.read();
      if (retained) {
        cursor = retained.cursor;
        for (const entry of retained.uncertainAccess ?? [])
          unknownAccess.set(entry.id, {
            action: entry.action,
            generation: entry.generation,
            ...(entry.restoreCommandId ? { restoreCommandId: entry.restoreCommandId } : {}),
          });
        publish({
          results: retained.results.filter(isLaunchResultItem),
          uncertain: new Set([
            ...state.uncertain,
            ...[...unknownAccess.keys()].map((id) => `access:${id}`),
          ]),
        });
      }
    },
    async lookup(id: string, digest?: string) {
      const ordinal = ++requestReadOrdinal;
      const epoch = mutationEpoch;
      const binding = { id, ...(digest === undefined ? {} : { digest }) };
      const matches = (item: Item) => matchesRequest(item, binding);
      const isCurrent = () => ordinal === requestReadOrdinal && epoch === mutationEpoch;
      while (isCurrent()) {
        const pageEpoch = pageReadEpoch;
        let item: Item;
        try {
          item = await client.lookup(id, digest);
          if (!matches(item)) throw new Error("Request binding mismatch");
        } catch (error) {
          if (!isCurrent()) return;
          if (pageEpoch !== pageReadEpoch) continue;
          if (
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === "item_unavailable"
          ) {
            const page = state.page;
            publish({
              unavailableItem: binding,
              ...(state.selectedItem && matches(state.selectedItem) ? { selectedItem: null } : {}),
              incoming: state.incoming.filter((entry) => !matches(entry)),
              resolvedItems: forgetResolved(state.resolvedItems, matches),
              ...(page
                ? { page: { ...page, records: page.records.filter((entry) => !matches(entry)) } }
                : {}),
            });
          }
          throw error;
        }
        if (!isCurrent()) return;
        if (pageEpoch !== pageReadEpoch) {
          const refreshed = latestPageItems.find(
            (entry) => bindingKey(entry.record) === bindingKey(item.record),
          );
          // Where the newer page has no copy, repeat the exact read for that snapshot.
          if (!refreshed) continue;
          publish({ selectedItem: refreshed, unavailableItem: null });
          return refreshed;
        }
        publish({ selectedItem: item, unavailableItem: null });
        acceptItem(item);
        return item;
      }
    },
    async withPolicyBarrier(write: () => Promise<void>) {
      if (policyWriting || state.pending.size > 0 || state.uncertain.size > 0) return;
      policyWriting = true;
      publish({ policyBarrier: true });
      ++mutationEpoch;
      try {
        await write();
      } finally {
        policyWriting = false;
        publish({ policyBarrier: false });
        await load();
      }
    },
    async watchResults() {
      if (feed) return;
      const owner = new AbortController();
      feed = owner;
      let retryDelayMs = feedRetryBaseMs;
      /** Says that updates are unavailable and waits longer each time; false once stopped. */
      const waitForRetry = async () => {
        publish({ error: FEED_UNAVAILABLE_ERROR });
        const waited = await waitForAbortOrDelay(retryDelayMs, owner.signal);
        retryDelayMs = Math.min(feedRetryMaxMs, retryDelayMs * 2);
        return waited && !owner.signal.aborted;
      };
      /** Repeats a failed read, so one failure neither ends the feed nor hides an old list. */
      const untilRead = async <T>(read: () => Promise<T>): Promise<T | null> => {
        while (!owner.signal.aborted) {
          try {
            return await read();
          } catch {
            if (owner.signal.aborted || !(await waitForRetry())) break;
          }
        }
        return null;
      };
      const reconcile = () => untilRead(() => reconcileFeed(owner.signal));
      try {
        const capabilities = await untilRead(() => client.capabilities());
        if (capabilities === null || owner.signal.aborted) return;
        observeCapabilities(capabilities);
        if (!capabilities.canDecide || !capabilities.features.has("changeFeed")) return;
        // First admission starts at head. Retained history never creates a toast.
        if (cursor === null) {
          const head = await untilRead(() => client.head());
          if (head === null || owner.signal.aborted) return;
          cursor = head;
        }
        persistAttention();
        // Current holds are actionable on reconnect even when no later change arrives.
        // The head cursor still prevents first-load replay of old creation results.
        await reconcile();
        let historyReset = false;
        while (!owner.signal.aborted) {
          let batch: ChangeBatch;
          try {
            batch = await client.changes(cursor, owner.signal);
            retryDelayMs = feedRetryBaseMs;
            if (state.error === FEED_UNAVAILABLE_ERROR) {
              publish({ error: null });
            }
          } catch (error) {
            if (owner.signal.aborted) break;
            const expiredHistory =
              typeof error === "object" &&
              error !== null &&
              "code" in error &&
              error.code === "history_unavailable";
            if (expiredHistory) {
              if (historyReset) throw error;
              // A rejected retained cursor is unavailable history, never evidence
              // that a decision or launch had no effect. Preserve attention and
              // uncertainty, restart once at head, and reconcile the current pages.
              historyReset = true;
              const head = await untilRead(() => client.head());
              if (head === null || owner.signal.aborted) break;
              cursor = head;
              persistAttention();
              await reconcile();
              continue;
            }
            if (!(await waitForRetry())) break;
            await reconcile();
            continue;
          }
          if (owner.signal.aborted) break;
          cursor = batch.cursor;
          const results = new Map(
            state.results.map((item) => [
              JSON.stringify([bindingKey(item.record), item.attempt]),
              item,
            ]),
          );
          // Only launch creation results enter `results`; all non-held items update `resolvedItems`
          // and any matching `selectedItem` so pinned rows show their observed outcome.
          const resolvedItems = rememberResolved(state.resolvedItems, batch.results);
          const uncertain = new Set(state.uncertain);
          let uncertainChanged = false;
          let selectedItem = state.selectedItem;
          const selectedKey = selectedItem ? bindingKey(selectedItem.record) : null;
          let recheckNotices = state.recheckNotices;
          for (const item of batch.results) {
            const key = bindingKey(item.record);
            if (item.record.status !== "held" && uncertain.delete(key)) {
              uncertainChanged = true;
            }
            if (selectedKey === key && shouldReplaceObservedItem(selectedItem ?? undefined, item)) {
              selectedItem = item;
            }
            const notice = recheckNotices[key];
            if (notice && notice.attempt !== item.attempt) {
              recheckNotices = withoutNotice(recheckNotices, key);
            }
            if (isLaunchResultItem(item) && item.outcome && item.outcome !== "awaiting")
              results.set(JSON.stringify([key, item.attempt]), item);
          }
          publish({
            results: [...results.values()],
            resolvedItems,
            ...(uncertainChanged ? { uncertain } : {}),
            ...(selectedItem !== state.selectedItem ? { selectedItem } : {}),
            ...(recheckNotices !== state.recheckNotices ? { recheckNotices } : {}),
          });
          persistAttention();
          await reconcile();
        }
      } catch {
        if (!owner.signal.aborted)
          publish({
            error:
              "Receiver result updates are unavailable. Refresh Requests for current evidence.",
          });
      } finally {
        if (feed === owner) feed = null;
      }
    },
    stopResults,
    invalidateConnection() {
      clearAuthorizedReadback(null);
    },
  };
}

/**
 * Keeps a pinned list's membership and order while showing each still-present row's latest
 * value. A row that left `live` keeps its last pinned value.
 */
export function refreshPinnedRows<T>(
  pinned: readonly T[],
  live: readonly T[],
  key: (item: T) => string,
): readonly T[] {
  const current = new Map(live.map((item) => [key(item), item]));
  return pinned.map((item) => current.get(key(item)) ?? item);
}

/** Pin membership and order until BOTH pointer and keyboard focus leave the action area. */
export function createActionFreeze<T>(key: (item: T) => string) {
  let pointer = false;
  let focus = false;
  let shown: readonly T[] = [];
  return {
    pointer(value: boolean) {
      pointer = value;
    },
    focus(value: boolean) {
      focus = value;
    },
    reconcile(next: readonly T[]) {
      shown = !pointer && !focus ? next : refreshPinnedRows(shown, next, key);
      return shown;
    },
  };
}
