import type {
  T3WorkstreamListResult,
  T3PlacementIdentity,
  WorkstreamDeclarationPage,
  WorkstreamDetail,
  WorkstreamEdgePage,
  WorkstreamHistoryPage,
  WorkstreamMembershipPage,
  WorkstreamReadContext,
  WorkstreamReferenceDetail,
  WorkstreamReferencePage,
  WorkstreamCommand,
  WorkstreamReceipt,
  WorkstreamsRegistrationContextAcceptedResponse,
} from "@t3tools/contracts";
import {
  EnvironmentHttpConflictError,
  EnvironmentInternalError,
  T3_PLACEMENT_MAX_IDENTITIES,
  T3_PLACEMENT_MAX_REQUEST_BYTES,
} from "@t3tools/contracts";
import {
  appendWorkstreamDtoPage,
  appendWorkstreamListResult,
  LiveWorkstreamMetadataCache,
  orderWorkstreamMetadata,
  type WorkstreamDtoPage,
  loadLiveT3Placements,
  type LiveT3Placements,
  workstreamBindingKey,
} from "@t3tools/client-runtime/state/workstreams";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  assertWorkstreamActionSnapshot,
  assertWorkstreamReadContext,
  WorkstreamActionError,
  type WorkstreamActionSnapshot,
} from "../jones/workstreams/workstreamActionSnapshot";
import {
  assignNativeThread,
  type NativeThreadAssignmentOptions,
  type NativeThreadAssignmentSnapshot,
} from "../jones/workstreams/nativeThreadAssignment";

import {
  runNativeAttestationRenewal,
  reconcileNativeRenewalJournal,
  nativeRenewalStorage,
} from "../jones/workstreams/nativeAttestationRenewal";

import { useWorkstreamsReconnectRefresh } from "../jones/workstreams/useWorkstreamsReconnectRefresh";

import { PrimaryEnvironmentHttpClient } from "../environments/primary/httpClient";
import { runPrimaryHttp } from "../lib/runtime";

type PrimaryClient = Effect.Success<typeof PrimaryEnvironmentHttpClient>;

const request = <A, E>(run: (client: PrimaryClient) => Effect.Effect<A, E>, signal?: AbortSignal) =>
  runPrimaryHttp(PrimaryEnvironmentHttpClient.pipe(Effect.flatMap(run)), { signal });

const metadataCache = new LiveWorkstreamMetadataCache();
const isHttpConflict = Schema.is(EnvironmentHttpConflictError);
const isInternalReadError = Schema.is(EnvironmentInternalError);
const CURSOR_RESTART_ATTEMPTS = 3;
const EMPTY_NATIVE_THREADS: readonly { readonly environmentId: string; readonly id: string }[] = [];

const isRestartableCursorStale = (cause: unknown): boolean =>
  isHttpConflict(cause) && cause.message === "workstream_cursor_stale";

/** A server without control-plane activation answers reads with this stable conflict. */
export const isWorkstreamsNotConfigured = (cause: unknown): boolean =>
  isHttpConflict(cause) && cause.message === "workstreams_not_configured";

/**
 * Error text for a failed list read, or null when Workstreams are simply not configured on the
 * server: retrying cannot succeed, so the sidebar shows ungrouped threads without an error.
 */
export const workstreamListErrorMessage = (cause: unknown): string | null =>
  isWorkstreamsNotConfigured(cause)
    ? null
    : cause instanceof Error
      ? cause.message
      : "Workstreams are unavailable.";

export interface CursorRestartOptions {
  readonly signal?: AbortSignal;
  readonly wait?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
}

const throwIfAborted = (signal?: AbortSignal): void => signal?.throwIfAborted();

const waitForRetry = (delayMs: number, signal?: AbortSignal): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    throwIfAborted(signal);
    const abort = () => {
      globalThis.clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    };
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", abort, { once: true });
  });

class WorkstreamRegistryVersionChanged extends Error {}

async function withTransientReadRecovery<A>(
  load: () => Promise<A>,
  signal: AbortSignal,
): Promise<A> {
  for (let retry = 0; ; retry += 1) {
    throwIfAborted(signal);
    try {
      const value = await load();
      throwIfAborted(signal);
      return value;
    } catch (cause) {
      throwIfAborted(signal);
      // CP outages share the opaque internal-error response; never retry reads indefinitely.
      if (
        retry === 5 ||
        (!(cause instanceof WorkstreamRegistryVersionChanged) &&
          (!isInternalReadError(cause) || cause.reason !== "internal_error"))
      )
        throw cause;
      await waitForRetry(1_000 * 2 ** retry, signal);
    }
  }
}

async function withCursorRestart<A>(
  load: () => Promise<A>,
  options: CursorRestartOptions = {},
): Promise<A> {
  const wait = options.wait ?? waitForRetry;
  for (let attempt = 0; attempt < CURSOR_RESTART_ATTEMPTS; attempt += 1) {
    throwIfAborted(options.signal);
    try {
      const result = await load();
      throwIfAborted(options.signal);
      return result;
    } catch (cause) {
      throwIfAborted(options.signal);
      if (!isRestartableCursorStale(cause) || attempt + 1 === CURSOR_RESTART_ATTEMPTS) throw cause;
      const delayMs = 50 * 2 ** attempt;
      if (options.signal === undefined) await wait(delayMs);
      else await wait(delayMs, options.signal);
    }
  }
  throw new Error("Workstream cursor restart policy is invalid.");
}

async function loadAllPages<Item>(
  load: (cursor?: string) => Promise<WorkstreamDtoPage<Item>>,
  signal?: AbortSignal,
): Promise<WorkstreamDtoPage<Item>> {
  throwIfAborted(signal);
  let result = await load();
  throwIfAborted(signal);
  const cursors = new Set<string>();
  while (result.next_cursor !== null) {
    throwIfAborted(signal);
    if (cursors.has(result.next_cursor)) throw new Error("Workstream pagination cursor repeated.");
    cursors.add(result.next_cursor);
    result = appendWorkstreamDtoPage(result, await load(result.next_cursor));
    throwIfAborted(signal);
  }
  return result;
}

export async function loadCompleteWorkstreamList(
  load: (cursor?: string) => Promise<T3WorkstreamListResult>,
  options: CursorRestartOptions = {},
): Promise<T3WorkstreamListResult> {
  return withCursorRestart(async () => {
    throwIfAborted(options.signal);
    let result = await load();
    throwIfAborted(options.signal);
    const cursors = new Set<string>();
    while (result.nextCursor !== null) {
      throwIfAborted(options.signal);
      if (cursors.has(result.nextCursor)) throw new Error("Workstream list cursor repeated.");
      cursors.add(result.nextCursor);
      result = appendWorkstreamListResult(result, await load(result.nextCursor));
      throwIfAborted(options.signal);
    }
    return result;
  }, options);
}

export interface WorkstreamDetailView {
  readonly detail: WorkstreamDetail;
  readonly memberships: WorkstreamMembershipPage;
  readonly declarations: WorkstreamDeclarationPage;
  readonly edges: WorkstreamEdgePage;
  readonly history: WorkstreamHistoryPage & {
    readonly coverage: "complete";
    readonly next_cursor: null;
  };
  readonly references: WorkstreamReferencePage;
}

export interface WorkstreamDetailLoaders {
  readonly detail: () => Promise<WorkstreamDetail>;
  readonly memberships: (cursor?: string) => Promise<WorkstreamMembershipPage>;
  readonly declarations: (cursor?: string) => Promise<WorkstreamDeclarationPage>;
  readonly edges: (cursor?: string) => Promise<WorkstreamEdgePage>;
  readonly history: (cursor?: string) => Promise<WorkstreamHistoryPage>;
  readonly references: (cursor?: string) => Promise<WorkstreamReferencePage>;
}

export async function loadCompleteWorkstreamDetail(
  loaders: WorkstreamDetailLoaders,
  options: CursorRestartOptions = {},
): Promise<WorkstreamDetailView> {
  return withCursorRestart(async () => {
    const [
      detailResult,
      membershipsResult,
      declarationsResult,
      edgesResult,
      historyResult,
      referencesResult,
    ] = await Promise.allSettled([
      loaders.detail(),
      loadAllPages(loaders.memberships, options.signal),
      loadAllPages(loaders.declarations, options.signal),
      loadAllPages(loaders.edges, options.signal),
      loadAllPages(loaders.history, options.signal),
      loadAllPages(loaders.references, options.signal),
    ] as const);
    const failures = [
      detailResult,
      membershipsResult,
      declarationsResult,
      edgesResult,
      historyResult,
      referencesResult,
    ].filter((result) => result.status === "rejected");
    const nonRestartableFailure = failures.find(
      (result) => result.status === "rejected" && !isRestartableCursorStale(result.reason),
    );
    if (nonRestartableFailure?.status === "rejected") throw nonRestartableFailure.reason;
    const staleFailure = failures[0];
    if (staleFailure?.status === "rejected") throw staleFailure.reason;
    if (
      detailResult.status !== "fulfilled" ||
      membershipsResult.status !== "fulfilled" ||
      declarationsResult.status !== "fulfilled" ||
      edgesResult.status !== "fulfilled" ||
      historyResult.status !== "fulfilled" ||
      referencesResult.status !== "fulfilled"
    )
      throw new Error("Workstream detail load did not settle.");
    const detail = detailResult.value;
    const memberships = membershipsResult.value;
    const declarations = declarationsResult.value;
    const edges = edgesResult.value;
    const history = historyResult.value;
    const references = referencesResult.value;
    const contexts: readonly WorkstreamReadContext[] = [
      memberships.context,
      declarations.context,
      edges.context,
      history.context,
      references.context,
    ];
    if (
      contexts.some(
        (context) =>
          context.owner_id !== detail.context.owner_id ||
          context.server_generation !== detail.context.server_generation ||
          context.registry_version !== detail.context.registry_version,
      )
    ) {
      throw new Error("Workstream detail changed while it was loading; reload it.");
    }
    if (history.next_cursor !== null)
      throw new Error("Workstream history load did not prove complete coverage.");
    return {
      detail,
      memberships,
      declarations,
      edges,
      history: { ...history, next_cursor: null, coverage: "complete" },
      references,
    };
  }, options);
}

export interface WorkstreamListView {
  readonly assignNativeThread?: (
    thread: { readonly environmentId: string; readonly id: string },
    destination: string | null,
    options: NativeThreadAssignmentOptions,
  ) => Promise<void>;
  readonly registrationContext?: WorkstreamsRegistrationContextAcceptedResponse | null;
  readonly loadActionSnapshot?: (options?: {
    readonly signal?: AbortSignal;
  }) => Promise<WorkstreamActionSnapshot>;
  readonly retry?: () => Promise<void>;
  readonly placementInventory: NativePlacementInventory;
  readonly placements: LiveT3Placements | null;
  readonly data: T3WorkstreamListResult | null;
  readonly error: string | null;
  readonly loading: boolean;
  readonly refresh: () => void;
  readonly submit: (command: WorkstreamCommand) => Promise<WorkstreamReceipt>;
  readonly runBindingOperation: <A>(
    operation: (submit: (command: WorkstreamCommand) => Promise<WorkstreamReceipt>) => Promise<A>,
  ) => Promise<A>;
  readonly loadDetail: (
    workstreamId: string,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<WorkstreamDetailView>;
  readonly loadReference: (
    nativeReferenceId: string,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<WorkstreamReferenceDetail>;
}

export async function loadCompleteWorkstreamReferences(
  load: (cursor?: string) => Promise<WorkstreamReferencePage>,
  options: CursorRestartOptions = {},
): Promise<WorkstreamReferencePage> {
  return withCursorRestart(() => loadAllPages(load, options.signal), options);
}

export async function reconcileWorkstreamCommands(input: {
  readonly commandIds: readonly string[];
  readonly observe: (id: string) => Promise<WorkstreamReceipt>;
  readonly resolved: (id: string) => void;
}): Promise<void> {
  for (const id of input.commandIds) {
    const receipt = await input.observe(id);
    if (receipt.state !== "committed" && receipt.state !== "rejected")
      throw new WorkstreamActionError("unknown");
    input.resolved(id);
  }
}

const actionAuthorityKey = (binding: T3WorkstreamListResult["binding"]) =>
  workstreamBindingKey({ ...binding, registryVersion: 0 });

export interface NativePlacementInventory {
  readonly coverage: "complete" | "partial";
  readonly identities: readonly T3PlacementIdentity[];
  readonly json: string;
  readonly totalIdentities: number;
}

interface PlacementCandidate {
  readonly key: string;
  readonly identity: T3PlacementIdentity;
}

interface BindingOperationRequest {
  readonly controller: AbortController;
  readonly acceptedBindingKeys: Set<string>;
}

const addBoundedPlacementCandidate = (
  heap: PlacementCandidate[],
  candidate: PlacementCandidate,
): void => {
  const replacingMaximum = heap.length === T3_PLACEMENT_MAX_IDENTITIES;
  if (replacingMaximum && candidate.key >= heap[0]!.key) return;
  if (replacingMaximum) heap[0] = candidate;
  else heap.push(candidate);

  if (!replacingMaximum) {
    let index = heap.length - 1;
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (heap[parent]!.key >= heap[index]!.key) break;
      [heap[parent], heap[index]] = [heap[index]!, heap[parent]!];
      index = parent;
    }
    return;
  }

  let index = 0;
  while (true) {
    const left = index * 2 + 1;
    if (left >= heap.length) return;
    const right = left + 1;
    const child = right < heap.length && heap[right]!.key > heap[left]!.key ? right : left;
    if (heap[index]!.key >= heap[child]!.key) return;
    [heap[index], heap[child]] = [heap[child]!, heap[index]!];
    index = child;
  }
};

export function nativePlacementInventory(
  nativeThreads: readonly { readonly environmentId: string; readonly id: string }[],
  preferred?: { readonly environmentId: string; readonly id: string } | null,
): NativePlacementInventory {
  const identityKeys = new Set<string>();
  const candidates: PlacementCandidate[] = [];
  for (const thread of nativeThreads) {
    const key = JSON.stringify([thread.environmentId, thread.id]);
    if (identityKeys.has(key)) continue;
    identityKeys.add(key);
    addBoundedPlacementCandidate(candidates, {
      key,
      identity: {
        source_instance_id: thread.environmentId,
        native_thread_id: thread.id,
      },
    });
  }
  const totalIdentities = identityKeys.size;
  const preferredKey = preferred ? JSON.stringify([preferred.environmentId, preferred.id]) : null;
  if (
    preferred &&
    preferredKey &&
    identityKeys.has(preferredKey) &&
    !candidates.some((entry) => entry.key === preferredKey)
  ) {
    if (candidates.length === T3_PLACEMENT_MAX_IDENTITIES) candidates.shift();
    candidates.push({
      key: preferredKey,
      identity: { source_instance_id: preferred.environmentId, native_thread_id: preferred.id },
    });
  }
  const selected: T3PlacementIdentity[] = [];
  const encoder = new TextEncoder();
  let requestBytes = encoder.encode(JSON.stringify({ identities: selected })).byteLength;
  candidates.sort((a, b) =>
    a.key === preferredKey
      ? -1
      : b.key === preferredKey
        ? 1
        : a.key < b.key
          ? -1
          : a.key > b.key
            ? 1
            : 0,
  );
  for (const { identity: value } of candidates) {
    const nextBytes =
      requestBytes +
      encoder.encode(JSON.stringify(value)).byteLength +
      (selected.length > 0 ? 1 : 0);
    if (nextBytes > T3_PLACEMENT_MAX_REQUEST_BYTES) break;
    selected.push(value);
    requestBytes = nextBytes;
  }
  if (preferredKey)
    selected.sort((a, b) => {
      const left = JSON.stringify([a.source_instance_id, a.native_thread_id]);
      const right = JSON.stringify([b.source_instance_id, b.native_thread_id]);
      return left < right ? -1 : left > right ? 1 : 0;
    });
  return {
    coverage: totalIdentities > selected.length ? "partial" : "complete",
    identities: selected,
    json: JSON.stringify(selected),
    totalIdentities,
  };
}

export function nativePlacementInventoryJson(
  nativeThreads: readonly { readonly environmentId: string; readonly id: string }[],
): string {
  return nativePlacementInventory(nativeThreads).json;
}

export function reuseNativePlacementIdentitySnapshot<
  Thread extends { readonly environmentId: string; readonly id: string },
>(previous: readonly Thread[], next: readonly Thread[]): readonly Thread[] {
  if (previous === next || previous.length !== next.length) return next;
  for (let index = 0; index < previous.length; index += 1) {
    const previousThread = previous[index]!;
    const nextThread = next[index]!;
    if (
      previousThread.environmentId !== nextThread.environmentId ||
      previousThread.id !== nextThread.id
    )
      return next;
  }
  return previous;
}

export function useWorkstreams(
  placementsEnabled = true,
  nativeThreads: readonly {
    readonly environmentId: string;
    readonly id: string;
  }[] = EMPTY_NATIVE_THREADS,
): WorkstreamListView {
  const nativeThreadsSnapshot = useRef(nativeThreads);
  nativeThreadsSnapshot.current = reuseNativePlacementIdentitySnapshot(
    nativeThreadsSnapshot.current,
    nativeThreads,
  );
  const stableNativeThreads = nativeThreadsSnapshot.current;
  const [preferredThread, setPreferredThread] = useState<{
    readonly environmentId: string;
    readonly id: string;
  } | null>(null);
  const inventory = useMemo(
    () =>
      nativePlacementInventory(
        placementsEnabled ? stableNativeThreads : EMPTY_NATIVE_THREADS,
        preferredThread,
      ),
    [placementsEnabled, stableNativeThreads, preferredThread],
  );
  const identities = useMemo(
    () => JSON.parse(inventory.json) as readonly T3PlacementIdentity[],
    [inventory.json],
  );
  const [registrationContext, setRegistrationContext] =
    useState<WorkstreamsRegistrationContextAcceptedResponse | null>(null);
  const unresolvedCommands = useRef(new Map<string, string>());
  const dataRef = useRef<T3WorkstreamListResult | null>(null);
  const [placements, setPlacements] = useState<LiveT3Placements | null>(null);
  const [data, setData] = useState<T3WorkstreamListResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const generation = useRef(0);
  const listRequest = useRef<AbortController | null>(null);
  const renewalRequest = useRef<AbortController | null>(null);
  const commandRequests = useRef(new Set<BindingOperationRequest>());
  const currentBindingKey = data ? workstreamBindingKey(data.binding) : null;
  const currentBindingKeyRef = useRef(currentBindingKey);
  currentBindingKeyRef.current = currentBindingKey;
  dataRef.current = data;
  const refresh = useCallback(() => {
    listRequest.current?.abort();
    renewalRequest.current?.abort();
    for (const operation of commandRequests.current) operation.controller.abort();
    generation.current += 1;
    setPlacements(null);
    setRegistrationContext(null);
    setRevision((value) => value + 1);
  }, []);
  useWorkstreamsReconnectRefresh(refresh);

  useEffect(() => {
    for (const operation of commandRequests.current) {
      if (
        (currentBindingKey === null || !operation.acceptedBindingKeys.has(currentBindingKey)) &&
        !operation.controller.signal.aborted
      )
        operation.controller.abort();
    }
  }, [currentBindingKey]);

  useEffect(() => {
    const requests = commandRequests.current;
    return () => {
      for (const operation of requests) operation.controller.abort();
      requests.clear();
    };
  }, []);

  useEffect(() => {
    listRequest.current?.abort();
    renewalRequest.current?.abort();
    const controller = new AbortController();
    listRequest.current = controller;
    const current = ++generation.current;
    setPlacements(null);
    setRegistrationContext(null);
    setLoading(true);
    const loadList = () =>
      loadCompleteWorkstreamList(
        (cursor) =>
          request(
            (client) =>
              client.workstreams.list({
                headers: {},
                payload: { limit: 50, ...(cursor === undefined ? {} : { cursor }) },
              }),
            controller.signal,
          ),
        { signal: controller.signal },
      );
    void withTransientReadRecovery(loadList, controller.signal)
      .then(async (value) => {
        if (generation.current !== current) return;
        let normalized = { ...value, items: [...orderWorkstreamMetadata(value.items)] };
        metadataCache.write(normalized);
        setData(metadataCache.read(normalized.binding));
        setError(null);
        let reloadList = false;
        const loadedContext = await withTransientReadRecovery(async () => {
          if (reloadList) {
            const updated = await loadList();
            if (generation.current !== current || controller.signal.aborted) return null;
            normalized = { ...updated, items: [...orderWorkstreamMetadata(updated.items)] };
            metadataCache.write(normalized);
            setData(metadataCache.read(normalized.binding));
            setPlacements(null);
          }
          const context = await request(
            (client) => client.workstreams.registrationContext({ headers: {} }),
            controller.signal,
          );
          if (
            context.owner_id === normalized.binding.ownerId &&
            context.principal_id === normalized.binding.principalId &&
            context.authorization_revision === normalized.binding.authorizationRevision &&
            context.server_generation === normalized.binding.serverGeneration &&
            context.registry_version !== normalized.binding.registryVersion
          ) {
            // Refresh both reads within this budget; authority mismatches never trigger recovery.
            reloadList = true;
            throw new WorkstreamRegistryVersionChanged();
          }
          return context;
        }, controller.signal).then(
          (context) => {
            if (context === null || generation.current !== current || controller.signal.aborted)
              return null;
            if (
              context.owner_id === normalized.binding.ownerId &&
              context.principal_id === normalized.binding.principalId &&
              context.authorization_revision === normalized.binding.authorizationRevision &&
              context.server_generation === normalized.binding.serverGeneration &&
              context.registry_version === normalized.binding.registryVersion
            ) {
              setRegistrationContext(context);
              return context;
            }
            return null;
          },
          (cause: unknown) => {
            if (generation.current === current) setRegistrationContext(null);
            if (reloadList && !(cause instanceof WorkstreamRegistryVersionChanged)) throw cause;
            return null;
          },
        );
        if (generation.current !== current || controller.signal.aborted) return;
        if (placementsEnabled) {
          try {
            const projection = await loadLiveT3Placements(normalized, identities, () =>
              request(
                (client) =>
                  client.workstreams.threadPlacements({
                    headers: {},
                    payload: { identities },
                  }),
                controller.signal,
              ),
            );
            if (generation.current === current) setPlacements(projection);
            if (loadedContext) {
              const storage = nativeRenewalStorage();
              if (!storage) {
                if (loadedContext.sources.some((source) => source.provider === "t3"))
                  setError(
                    "Automatic Workstream verification needs browser storage. Existing verification expires on schedule.",
                  );
                return;
              }
              const renewal = new AbortController();
              renewalRequest.current = renewal;
              const check = () => {
                if (generation.current !== current || controller.signal.aborted) renewal.abort();
                renewal.signal.throwIfAborted();
              };
              const read = async <A, E>(run: (client: PrimaryClient) => Effect.Effect<A, E>) => {
                check();
                const result = await request(run, renewal.signal);
                check();
                return result;
              };
              let renewalUnavailable = false;
              void runNativeAttestationRenewal({
                initial: { data: normalized, context: loadedContext, placements: projection },
                identities,
                signal: renewal.signal,
                storage,
                commandPending: (id, pending) => {
                  if (pending)
                    unresolvedCommands.current.set(id, actionAuthorityKey(normalized.binding));
                  else unresolvedCommands.current.delete(id);
                },
                load: async () => {
                  check();
                  const live = await loadCompleteWorkstreamList(
                    (cursor) =>
                      read((client) =>
                        client.workstreams.list({
                          headers: {},
                          payload: { limit: 50, ...(cursor === undefined ? {} : { cursor }) },
                        }),
                      ),
                    { signal: renewal.signal },
                  );
                  check();
                  const context = await read((client) =>
                    client.workstreams.registrationContext({ headers: {} }),
                  );
                  const placements = await loadLiveT3Placements(live, identities, () =>
                    read((client) =>
                      client.workstreams.threadPlacements({ headers: {}, payload: { identities } }),
                    ),
                  );
                  return { data: live, context, placements };
                },
                references: (cursor) =>
                  read((client) =>
                    client.workstreams.references({
                      headers: {},
                      payload: { limit: 100, ...(cursor === undefined ? {} : { cursor }) },
                    }),
                  ),
                reference: (nativeReferenceId) =>
                  read((client) =>
                    client.workstreams.reference({ headers: {}, params: { nativeReferenceId } }),
                  ),
                memberships: (workstreamId, cursor) =>
                  read((client) =>
                    client.workstreams.memberships({
                      headers: {},
                      params: { workstreamId },
                      payload: { limit: 100, ...(cursor === undefined ? {} : { cursor }) },
                    }),
                  ),
                submit: (command) =>
                  read((client) =>
                    client.workstreams.submit({ headers: {}, payload: { command } }),
                  ),
                observe: (commandId) =>
                  read((client) =>
                    client.workstreams.command({ headers: {}, params: { commandId } }),
                  ),
                publish: (snapshot) => {
                  check();
                  metadataCache.write(snapshot.data);
                  setData(metadataCache.read(snapshot.data.binding));
                  setRegistrationContext(snapshot.context);
                  setPlacements(snapshot.placements);
                  if (!renewalUnavailable) setError(null);
                },
                unavailable: () => {
                  check();
                  renewalUnavailable = true;
                  setError(
                    "Workstream verification is unavailable. Existing verification expires on schedule; Retry reloads access and checks pending commands.",
                  );
                },
              }).catch(() => {
                if (!renewal.signal.aborted && generation.current === current)
                  setError(
                    "Workstream verification is unavailable. Retry to reload current access.",
                  );
              });
            }
          } catch {
            if (generation.current === current) setPlacements(null);
          }
        }
      })
      .catch((cause: unknown) => {
        if (generation.current !== current || controller.signal.aborted) return;
        // Authorization/session lifecycle failures must hide previously authorized content.
        metadataCache.purgeAuthorization();
        setData(null);
        setError(workstreamListErrorMessage(cause));
      })
      .finally(() => {
        if (listRequest.current === controller) listRequest.current = null;
        if (generation.current === current) setLoading(false);
      });
    return () => {
      controller.abort();
      renewalRequest.current?.abort();
      if (listRequest.current === controller) listRequest.current = null;
      generation.current += 1;
    };
  }, [revision, placementsEnabled, identities]);

  useEffect(() => {
    if (!placements || placements.items.length === 0) return;
    const expiry = Math.min(...placements.items.map((item) => Date.parse(item.expires_at)));
    const timer = window.setTimeout(
      () =>
        setPlacements((current) => {
          if (current !== placements) return current;
          const items = current.items.filter((item) => Date.parse(item.expires_at) > Date.now());
          return items.length ? { ...current, items } : null;
        }),
      Math.max(0, Math.min(2_147_483_647, expiry - Date.now())),
    );
    return () => window.clearTimeout(timer);
  }, [placements]);

  const runBindingOperation = useCallback(
    async <A>(
      operation: (submit: (command: WorkstreamCommand) => Promise<WorkstreamReceipt>) => Promise<A>,
    ) => {
      renewalRequest.current?.abort();
      const startedBinding = data?.binding;
      if (startedBinding === undefined) throw new Error("Workstream binding is unavailable.");
      const authority = actionAuthorityKey(startedBinding);
      const startedGeneration = generation.current;
      if ([...unresolvedCommands.current.values()].includes(authority))
        throw new WorkstreamActionError("unknown");
      const controller = new AbortController();
      const operationRequest: BindingOperationRequest = {
        controller,
        acceptedBindingKeys: new Set([workstreamBindingKey(startedBinding)]),
      };
      commandRequests.current.add(operationRequest);
      let commandAttempted = false;
      let refreshAfterOperation = false;
      const currentBindingIsAccepted = () => {
        const key = currentBindingKeyRef.current;
        return key !== null && operationRequest.acceptedBindingKeys.has(key);
      };
      const assertCurrentBinding = () => {
        if (
          (!currentBindingIsAccepted() || generation.current !== startedGeneration) &&
          !controller.signal.aborted
        )
          controller.abort();
        controller.signal.throwIfAborted();
      };
      const acceptReceiptBinding = (receipt: WorkstreamReceipt) => {
        if (receipt.state !== "committed") return;
        operationRequest.acceptedBindingKeys.add(
          workstreamBindingKey({ ...startedBinding, registryVersion: receipt.registry_version }),
        );
      };
      const submitCommand = async (command: WorkstreamCommand) => {
        assertCurrentBinding();
        commandAttempted = true;
        unresolvedCommands.current.set(command.command_id, authority);
        let receipt = await request(
          (client) => client.workstreams.submit({ headers: {}, payload: { command } }),
          controller.signal,
        );
        acceptReceiptBinding(receipt);
        assertCurrentBinding();
        // Pending effects reconcile through the exact GET route; commands are never resubmitted.
        while (receipt.state === "pending" || receipt.state === "unresolved") {
          const retryAfterSeconds = receipt.retry_after_seconds;
          await waitForRetry(
            Math.min(30_000, Math.max(250, retryAfterSeconds * 1_000)),
            controller.signal,
          );
          assertCurrentBinding();
          receipt = await request(
            (client) =>
              client.workstreams.command({
                headers: {},
                params: { commandId: command.command_id },
              }),
            controller.signal,
          );
          acceptReceiptBinding(receipt);
          assertCurrentBinding();
        }
        if (receipt.state === "committed" || receipt.state === "rejected")
          unresolvedCommands.current.delete(command.command_id);
        return receipt;
      };
      try {
        const value = await operation(submitCommand);
        assertCurrentBinding();
        refreshAfterOperation = true;
        return value;
      } catch (cause) {
        if (!controller.signal.aborted && currentBindingIsAccepted()) {
          generation.current += 1;
          setPlacements(null);
          metadataCache.purgeAuthorization();
          setData(null);
          setRegistrationContext(null);
          setError("Workstreams changed or are unavailable. Retry to reload current access.");
          refreshAfterOperation = commandAttempted;
        }
        throw cause;
      } finally {
        commandRequests.current.delete(operationRequest);
        if (refreshAfterOperation && !controller.signal.aborted && currentBindingIsAccepted())
          refresh();
      }
    },
    [data?.binding, refresh],
  );
  const submit = useCallback(
    (command: WorkstreamCommand) => runBindingOperation((submitCommand) => submitCommand(command)),
    [runBindingOperation],
  );

  const assignThread = useCallback(
    async (
      thread: { readonly environmentId: string; readonly id: string },
      destination: string | null,
      options: NativeThreadAssignmentOptions,
    ) => {
      const started = dataRef.current;
      if (!started || !placementsEnabled) throw new WorkstreamActionError("stale");
      const authority = actionAuthorityKey(started.binding);
      const startedGeneration = generation.current;
      const check = () => {
        options.signal?.throwIfAborted();
        if (
          generation.current !== startedGeneration ||
          !dataRef.current ||
          actionAuthorityKey(dataRef.current.binding) !== authority
        )
          throw new WorkstreamActionError("stale");
      };
      const loadSnapshot = async (
        referenceId?: string,
      ): Promise<NativeThreadAssignmentSnapshot> => {
        check();
        const load = <A, E>(run: (client: PrimaryClient) => Effect.Effect<A, E>) =>
          request(run, options.signal);
        const live = await loadCompleteWorkstreamList(
          (cursor) =>
            load((client) =>
              client.workstreams.list({
                headers: {},
                payload: { limit: 50, ...(cursor === undefined ? {} : { cursor }) },
              }),
            ),
          options,
        );
        check();
        if (actionAuthorityKey(live.binding) !== authority)
          throw new WorkstreamActionError("stale");
        const context = await load((client) =>
          client.workstreams.registrationContext({ headers: {} }),
        );
        check();
        const selected = [
          { source_instance_id: thread.environmentId, native_thread_id: thread.id },
        ];
        const projection = await loadLiveT3Placements(live, selected, () =>
          load((client) =>
            client.workstreams.threadPlacements({
              headers: {},
              payload: { identities: selected },
            }),
          ),
        );
        check();
        const referenceIds = new Set(projection.items.map((item) => item.native_reference_id));
        if (
          referenceIds.size > 1 ||
          (referenceId !== undefined && [...referenceIds].some((id) => id !== referenceId))
        )
          throw new WorkstreamActionError("ambiguous");
        const selectedReference = referenceId ?? [...referenceIds][0];
        const reference =
          selectedReference === undefined
            ? null
            : await load((client) =>
                client.workstreams.reference({
                  headers: {},
                  params: { nativeReferenceId: selectedReference },
                }),
              );
        check();
        const destinationMemberships =
          destination === null
            ? null
            : await loadAllPages(
                (cursor) =>
                  load((client) =>
                    client.workstreams.memberships({
                      headers: {},
                      params: { workstreamId: destination },
                      payload: { limit: 50, ...(cursor === undefined ? {} : { cursor }) },
                    }),
                  ),
                options.signal,
              );
        check();
        assertWorkstreamReadContext(live, context);
        return {
          data: live,
          registrationContext: context,
          placements: projection,
          reference,
          destinationMemberships,
        };
      };
      await assignNativeThread({
        data: started,
        thread,
        destination,
        loadSnapshot,
        runBindingOperation,
        ...options,
      });
      options.signal?.throwIfAborted();
      setPreferredThread({ environmentId: thread.environmentId, id: thread.id });
    },
    [placementsEnabled, runBindingOperation],
  );

  const loadDetail = useCallback(
    async (workstreamId: string, options: { readonly signal?: AbortSignal } = {}) => {
      try {
        const load = <A, E>(run: (client: PrimaryClient) => Effect.Effect<A, E>) =>
          request(run, options.signal);
        return await loadCompleteWorkstreamDetail(
          {
            detail: () =>
              load((client) =>
                client.workstreams.detail({ headers: {}, params: { workstreamId } }),
              ),
            memberships: (cursor) =>
              load((client) =>
                client.workstreams.memberships({
                  headers: {},
                  params: { workstreamId },
                  payload: { limit: 50, ...(cursor === undefined ? {} : { cursor }) },
                }),
              ),
            declarations: (cursor) =>
              load((client) =>
                client.workstreams.declarations({
                  headers: {},
                  params: { workstreamId },
                  payload: { limit: 50, ...(cursor === undefined ? {} : { cursor }) },
                }),
              ),
            edges: (cursor) =>
              load((client) =>
                client.workstreams.edges({
                  headers: {},
                  params: { workstreamId },
                  payload: { limit: 50, ...(cursor === undefined ? {} : { cursor }) },
                }),
              ),
            history: (cursor) =>
              load((client) =>
                client.workstreams.history({
                  headers: {},
                  params: { workstreamId },
                  payload: { limit: 50, ...(cursor === undefined ? {} : { cursor }) },
                }),
              ),
            references: (cursor) =>
              load((client) =>
                client.workstreams.references({
                  headers: {},
                  payload: { limit: 50, ...(cursor === undefined ? {} : { cursor }) },
                }),
              ),
          },
          options,
        );
      } catch (cause) {
        if (options.signal?.aborted) throw cause;
        generation.current += 1;
        setPlacements(null);
        metadataCache.purgeAuthorization();
        setData(null);
        setError(cause instanceof Error ? cause.message : "Workstreams are unavailable.");
        throw cause;
      }
    },
    [],
  );

  const loadReference = useCallback(
    async (nativeReferenceId: string, options: { readonly signal?: AbortSignal } = {}) => {
      try {
        return await request(
          (client) => client.workstreams.reference({ headers: {}, params: { nativeReferenceId } }),
          options.signal,
        );
      } catch (cause) {
        if (options.signal?.aborted) throw cause;
        generation.current += 1;
        setPlacements(null);
        metadataCache.purgeAuthorization();
        setData(null);
        setError(cause instanceof Error ? cause.message : "Workstreams are unavailable.");
        throw cause;
      }
    },
    [],
  );

  const loadActionSnapshot = useCallback(
    async (options: { readonly signal?: AbortSignal } = {}): Promise<WorkstreamActionSnapshot> => {
      const started = dataRef.current?.binding;
      if (!started) throw new WorkstreamActionError("stale");
      const live = await loadCompleteWorkstreamList(
        (cursor) =>
          request(
            (client) =>
              client.workstreams.list({
                headers: {},
                payload: { limit: 50, ...(cursor === undefined ? {} : { cursor }) },
              }),
            options.signal,
          ),
        options,
      );
      options.signal?.throwIfAborted();
      const current = dataRef.current?.binding;
      if (
        !started ||
        !current ||
        actionAuthorityKey(started) !== actionAuthorityKey(current) ||
        actionAuthorityKey(started) !== actionAuthorityKey(live.binding)
      )
        throw new WorkstreamActionError("stale");
      const references = await loadCompleteWorkstreamReferences(
        (cursor) =>
          request(
            (client) =>
              client.workstreams.references({
                headers: {},
                payload: { limit: 50, ...(cursor === undefined ? {} : { cursor }) },
              }),
            options.signal,
          ),
        options,
      );
      const context = await request(
        (client) => client.workstreams.registrationContext({ headers: {} }),
        options.signal,
      );
      options.signal?.throwIfAborted();
      if (
        !dataRef.current ||
        actionAuthorityKey(started) !== actionAuthorityKey(dataRef.current.binding)
      )
        throw new WorkstreamActionError("stale");
      const snapshot: WorkstreamActionSnapshot = {
        data: live,
        references,
        placements: null,
        registrationContext: context,
      };
      assertWorkstreamActionSnapshot(snapshot);
      return snapshot;
    },
    [],
  );
  const retry = useCallback(async () => {
    const started = dataRef.current?.binding;
    if (!started) throw new WorkstreamActionError("stale");
    const authority = actionAuthorityKey(started);
    const startedGeneration = generation.current;
    renewalRequest.current?.abort();
    const check = () => {
      if (
        generation.current !== startedGeneration ||
        !dataRef.current ||
        actionAuthorityKey(dataRef.current.binding) !== authority
      )
        throw new WorkstreamActionError("stale");
    };
    const initial = await loadActionSnapshot();
    const observe = async (id: string) => {
      check();
      const receipt = await request((client) =>
        client.workstreams.command({ headers: {}, params: { commandId: id } }),
      );
      check();
      return receipt;
    };
    check();
    const storage = nativeRenewalStorage();
    if (storage && initial.registrationContext?.state === "ready") {
      // The fresh reads and refresh below own readback; a committed receipt is never placement proof.
      const { settled } = await reconcileNativeRenewalJournal({
        snapshot: { data: initial.data, context: initial.registrationContext },
        storage,
        observe,
        check,
        commandPending: (id, pending) => {
          if (pending) unresolvedCommands.current.set(id, authority);
          else unresolvedCommands.current.delete(id);
        },
      });
      if (!settled) throw new WorkstreamActionError("unknown");
    }
    await reconcileWorkstreamCommands({
      commandIds: [...unresolvedCommands.current]
        .filter(([, key]) => key === authority)
        .map(([id]) => id),
      observe,
      resolved: (id) => unresolvedCommands.current.delete(id),
    });
    const snapshot = await loadActionSnapshot();
    check();
    metadataCache.write(snapshot.data);
    setData(metadataCache.read(snapshot.data.binding));
    setRegistrationContext(snapshot.registrationContext);
    setError(null);
    refresh();
  }, [loadActionSnapshot, refresh]);

  return {
    assignNativeThread: assignThread,
    registrationContext,
    loadActionSnapshot,
    retry,
    placementInventory: inventory,
    placements,
    data,
    error,
    loading,
    refresh,
    submit,
    runBindingOperation,
    loadDetail,
    loadReference,
  };
}
