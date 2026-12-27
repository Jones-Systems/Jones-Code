import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { viewerMetadata } from "../jones/previewPrivacy/ViewerMetadata.ts";
import type { PreviewProfileError } from "@t3tools/contracts/jones/browserProfiles";
import type { ServerBrowserOperationError } from "./ServerBrowserPage.ts";
import type {
  PreviewCliOpenReceipt,
  PreviewCliStatusResult,
} from "@t3tools/contracts/jones/browserHandoff";
import type { EnvironmentPreviewOpenRequest } from "@t3tools/contracts/environmentHttp";
import {
  type PreviewCloseInput,
  type PreviewEvent,
  type PreviewError,
  type PreviewListInput,
  type PreviewListResult,
  type PreviewOpenInput,
  type PreviewNavStatus,
  type PreviewReportStatusInput,
  type PreviewResizeInput,
  type PreviewAdjustInput,
  type PreviewSessionSnapshot,
  PreviewInvalidUrlError,
  FILL_PREVIEW_VIEWPORT,
  PreviewSessionLookupError,
  PreviewControlRequiredError,
} from "@t3tools/contracts/preview";
import {
  isPreviewUrlNormalizationError,
  newPreviewTabId,
  normalizePreviewUrl,
} from "@t3tools/shared/preview";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";

interface ServerTabRuntime {
  readonly profileName?: (profileId: string) => string | undefined;
  readonly privateEpoch?: (key: string) => symbol | undefined;
  readonly privateOwner?: (key: string) => string | null | undefined;
  readonly inheritPrivacy?: (snapshot: PreviewSessionSnapshot) => void;
  readonly withProfile?: (
    input: PreviewOpenInput & { readonly automationOwner?: string },
    open: (input: PreviewOpenInput) => Effect.Effect<PreviewSessionSnapshot, PreviewError>,
  ) => Effect.Effect<PreviewSessionSnapshot, PreviewError>;
  readonly mayOperate?: (threadId: string, tabId: string | undefined, sessionId: string) => boolean;
  readonly resolveProfile?: (
    input: PreviewOpenInput & { readonly automationOwner?: string },
  ) => Effect.Effect<
    Pick<PreviewSessionSnapshot, "profileId" | "runtime" | "headless" | "storeClass">,
    PreviewProfileError
  >;
  readonly reload: (input: PreviewAdjustInput) => Effect.Effect<void, PreviewError>;
  readonly open: (
    input: EnvironmentPreviewOpenRequest,
  ) => Effect.Effect<PreviewCliOpenReceipt, PreviewError | ServerBrowserOperationError>;
  readonly status: (threadId?: string) => PreviewCliStatusResult;
}

export class PreviewManager extends Context.Service<
  PreviewManager,
  {
    readonly open: (
      input: PreviewOpenInput & {
        readonly automationOwner?: string;
        /** Runs before the `opened` event publishes, so subscribers find state keyed by the tab. */
        readonly beforePublish?: (snapshot: PreviewSessionSnapshot) => void;
      },
      viewerSessionId?: string,
    ) => Effect.Effect<PreviewSessionSnapshot, PreviewError>;
    readonly reportStatus: (
      input: PreviewReportStatusInput & { readonly serverControlled?: boolean },
      isCurrent?: () => boolean,
    ) => Effect.Effect<void, PreviewError>;
    /** Reserves headless ownership before launch, then records the actual engine for either runtime. */
    readonly markHeadless: (
      input: PreviewCloseInput & { readonly tabId: string; readonly desktop?: boolean } & Pick<
          PreviewSessionSnapshot,
          "engineLabel" | "engine" | "storeClass" | "profileName"
        >,
    ) => Effect.Effect<void, PreviewError>;
    /** Publishes the tab's unchanged snapshot again, for clients that dropped the tab. */
    readonly announce: (
      input: PreviewCloseInput & { readonly tabId: string },
    ) => Effect.Effect<void, PreviewError>;
    /** Jones: tells clients whether a person signs in privately in the tab, and where it is then. */
    readonly markPrivate: (
      input: PreviewCloseInput & {
        readonly tabId: string;
        readonly privateSignIn: boolean;
        readonly navStatus?: PreviewNavStatus | undefined;
        readonly canGoBack?: boolean;
        readonly canGoForward?: boolean;
        readonly isCurrent?: () => boolean;
      },
    ) => Effect.Effect<void, PreviewError>;
    readonly requestReveal: (
      input: PreviewCloseInput & { readonly tabId: string; readonly force: boolean },
    ) => Effect.Effect<void, PreviewError>;
    readonly resize: (
      input: PreviewResizeInput,
      viewerSessionId?: string,
    ) => Effect.Effect<PreviewSessionSnapshot, PreviewError>;
    readonly adjust: (
      input: PreviewAdjustInput,
      viewerSessionId?: string,
    ) => Effect.Effect<PreviewSessionSnapshot, PreviewError>;
    readonly close: (
      input: PreviewCloseInput,
      viewerSessionId?: string,
    ) => Effect.Effect<void, PreviewError>;
    readonly registerRuntime: (
      runtime: ServerTabRuntime,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly runtime?: () => ServerTabRuntime | undefined;
    /** Runs before closed events publish, while clients still own their page surfaces. */
    readonly registerBeforeClose: (
      handler: (snapshots: ReadonlyArray<PreviewSessionSnapshot>) => Effect.Effect<void>,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly profileInUse: (id: string) => Effect.Effect<boolean>;
    readonly announceProfile: (id: string) => Effect.Effect<void>;
    readonly projectEventsFor: (
      viewer: string,
    ) => Effect.Effect<(event: PreviewEvent) => PreviewEvent>;
    readonly list: (
      input: PreviewListInput,
      viewerSessionId?: string,
    ) => Effect.Effect<PreviewListResult>;
    readonly events: Stream.Stream<PreviewEvent>;
    readonly subscribeEvents: Effect.Effect<PubSub.Subscription<PreviewEvent>, never, Scope.Scope>;
  }
>()("t3/preview/Manager/PreviewManager") {}

/** Resolve once when each subscriber starts. Ownership is checked on every item. */
export const eventsForViewer = (
  manager: Pick<PreviewManager["Service"], "events" | "projectEventsFor">,
  viewer: string,
) =>
  Stream.unwrap(
    Effect.suspend(() => manager.projectEventsFor(viewer)).pipe(
      Effect.map((project) => Stream.map(manager.events, project)),
    ),
  );

interface ManagerState {
  readonly sessions: ReadonlyMap<string, PreviewSessionSnapshot>;
  readonly revision: number;
}

const initialState: ManagerState = { sessions: new Map(), revision: 0 };

type PreviewEventDraft = PreviewEvent extends infer Event
  ? Event extends { readonly revision: number }
    ? Omit<Event, "revision" | "serverEpoch">
    : never
  : never;

const compositeKey = (threadId: string, tabId: string): string => `${threadId}\u0000${tabId}`;

const sessionsForThread = (
  state: ManagerState,
  threadId: string,
): ReadonlyArray<PreviewSessionSnapshot> => {
  const out: PreviewSessionSnapshot[] = [];
  for (const session of state.sessions.values()) {
    if (session.threadId === threadId) out.push(session);
  }
  return out;
};

const normalizeUrl = (rawUrl: string): Effect.Effect<string, PreviewInvalidUrlError> =>
  Effect.try({
    try: () => normalizePreviewUrl(rawUrl),
    catch: (cause) => {
      if (isPreviewUrlNormalizationError(cause)) {
        return new PreviewInvalidUrlError({
          inputLength: cause.inputLength,
          reason: cause.reason,
          protocol: cause.protocol,
          cause,
        });
      }

      return new PreviewInvalidUrlError({
        inputLength: rawUrl.length,
        reason: "unexpected",
        cause,
      });
    },
  });

const currentIsoTimestamp = DateTime.now.pipe(Effect.map(DateTime.formatIso));

/** @public */
export const make = Effect.gen(function* PreviewManagerMake() {
  const random = yield* SecureRandom.SecureRandom;
  const serverEpoch = yield* random.uuidV4();
  const stateRef = yield* SynchronizedRef.make<ManagerState>(initialState);
  const eventsPubSub = yield* PubSub.unbounded<PreviewEvent>();
  const events: Stream.Stream<PreviewEvent> = Stream.fromPubSub(eventsPubSub);
  const beforeClose = new Set<
    (snapshots: ReadonlyArray<PreviewSessionSnapshot>) => Effect.Effect<void>
  >();
  let runtime: ServerTabRuntime | undefined;
  const serverProfileId = (snapshot: PreviewSessionSnapshot) =>
    snapshot.runtime === "server" &&
    (snapshot.storeClass !== "desktop" || snapshot.automationOwner !== undefined)
      ? snapshot.profileId
      : undefined;
  const currentProfile = (snapshot: PreviewSessionSnapshot) => {
    const id = serverProfileId(snapshot);
    const profileName = id ? runtime?.profileName?.(id) : undefined;
    return profileName && profileName !== snapshot.profileName
      ? { ...snapshot, profileName }
      : snapshot;
  };
  const metadata = viewerMetadata(
    ({ threadId, tabId }) => runtime?.privateOwner?.(compositeKey(threadId, tabId)),
    ({ threadId, tabId }) => runtime?.privateEpoch?.(compositeKey(threadId, tabId)),
  );
  const registerRuntime: PreviewManager["Service"]["registerRuntime"] = (handler) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        runtime = handler;
      }),
      () =>
        Effect.sync(() => {
          if (runtime === handler) runtime = undefined;
        }),
    );
  const registerBeforeClose: PreviewManager["Service"]["registerBeforeClose"] = (handler) =>
    Effect.acquireRelease(
      Effect.sync(() => beforeClose.add(handler)),
      () => Effect.sync(() => beforeClose.delete(handler)),
    ).pipe(Effect.asVoid);

  /** Publish inside the lock to preserve state-transition order. */
  const mutateExistingSession = <R, E>(
    threadId: string,
    tabId: string,
    mutator: (
      session: PreviewSessionSnapshot,
    ) => Effect.Effect<
      { next: PreviewSessionSnapshot; emit: PreviewEventDraft | null; result: R },
      E
    >,
  ): Effect.Effect<R, E | PreviewSessionLookupError> =>
    SynchronizedRef.modifyEffect(stateRef, (state) => {
      const session = state.sessions.get(compositeKey(threadId, tabId));
      if (!session) {
        return Effect.fail<E | PreviewSessionLookupError>(
          new PreviewSessionLookupError({ threadId, tabId }),
        );
      }
      return mutator(currentProfile(metadata.current(session))).pipe(
        Effect.flatMap(
          Effect.fn("PreviewManager.commitMutation")(function* ({ next, emit, result }) {
            const revision = emit ? state.revision + 1 : state.revision;
            if (emit) {
              yield* PubSub.publish(
                eventsPubSub,
                metadata.classify(
                  {
                    ...emit,
                    revision,
                    serverEpoch,
                  } as PreviewEvent,
                  next,
                ),
              );
            }
            const sessions = new Map(state.sessions);
            sessions.set(compositeKey(threadId, tabId), next);
            return [result, { sessions, revision }] as const;
          }),
        ),
      );
    });

  const openSession: PreviewManager["Service"]["open"] = Effect.fn("PreviewManager.open")(
    function* (input, viewerSessionId) {
      if (
        input.openerTabId &&
        viewerSessionId !== undefined &&
        runtime?.mayOperate?.(input.threadId, input.openerTabId, viewerSessionId) === false
      )
        return yield* new PreviewControlRequiredError({ tabId: input.openerTabId });
      const profile = runtime?.resolveProfile ? yield* runtime.resolveProfile(input) : undefined;
      const targetRuntime = profile?.runtime ?? input.runtime;
      // Persisted client surfaces must not bind to a different tab after a server restart.
      const tabId = `${newPreviewTabId()}${targetRuntime === "server" ? `_${serverEpoch}` : ""}`;
      const updatedAt = yield* currentIsoTimestamp;
      const snapshot: PreviewSessionSnapshot = {
        threadId: input.threadId,
        tabId,
        navStatus: input.url
          ? { _tag: "Loading", url: yield* normalizeUrl(input.url), title: "" }
          : { _tag: "Idle" },
        canGoBack: false,
        canGoForward: false,
        viewport: input.viewport ?? FILL_PREVIEW_VIEWPORT,
        ...(input.profileId === undefined ? {} : { profileId: input.profileId }),
        ...(targetRuntime === undefined ? {} : { runtime: targetRuntime }),
        ...profile,
        ...(input.colorScheme === undefined ? {} : { colorScheme: input.colorScheme }),
        ...(input.zoomFactor === undefined ? {} : { zoomFactor: input.zoomFactor }),
        ...(targetRuntime === "server" && input.automationOwner !== undefined
          ? { automationOwner: input.automationOwner }
          : {}),
        ...(input.reveal === undefined ? {} : { reveal: input.reveal }),
        ...(input.openerTabId === undefined ? {} : { openerTabId: input.openerTabId }),
        updatedAt,
      };
      return yield* SynchronizedRef.modifyEffect(stateRef, (state) =>
        Effect.gen(function* () {
          const revision = state.revision + 1;
          const sessions = new Map(state.sessions);
          // Jones: a tab that a private one opens is private from its first event on.
          const opener = sessions.get(compositeKey(input.threadId, input.openerTabId ?? ""));
          const key = compositeKey(input.threadId, tabId);
          input.beforePublish?.(snapshot);
          const privateOpener =
            opener?.privateSignIn ||
            (opener &&
              runtime?.privateOwner?.(compositeKey(opener.threadId, opener.tabId)) !== undefined);
          const opened: PreviewSessionSnapshot =
            privateOpener || runtime?.privateOwner?.(key) !== undefined
              ? { ...snapshot, privateSignIn: true, headless: true, runtime: "server" }
              : snapshot;
          runtime?.inheritPrivacy?.(opened);
          sessions.set(compositeKey(input.threadId, tabId), opened);
          yield* PubSub.publish(
            eventsPubSub,
            metadata.classify(
              {
                type: "opened",
                threadId: input.threadId,
                tabId,
                createdAt: snapshot.updatedAt,
                serverEpoch,
                revision,
                snapshot: opened,
              },
              opened,
            ),
          );
          return [metadata.snapshotFor(opened, viewerSessionId), { sessions, revision }] as const;
        }),
      );
    },
  );

  const open: PreviewManager["Service"]["open"] = (input, viewer) => {
    const guarded = Effect.suspend(
      () =>
        runtime?.withProfile?.(input, (resolved) => openSession(resolved, viewer)) ??
        openSession(input, viewer),
    );
    // Existing preview.open clients only decode the original error tags.
    return viewer === undefined
      ? guarded
      : guarded.pipe(
          Effect.catchTags({
            PreviewProfileError: (error) =>
              Effect.fail(
                new PreviewControlRequiredError({
                  tabId: input.openerTabId ?? "",
                  profileMessage: error.message,
                }),
              ),
          }),
        );
  };

  const reportStatus: PreviewManager["Service"]["reportStatus"] = Effect.fn(
    "PreviewManager.reportStatus",
  )(function* (input, isCurrent) {
    yield* mutateExistingSession(
      input.threadId,
      input.tabId,
      Effect.fn("PreviewManager.reportSessionStatus")(function* (session) {
        if (session.runtime === "server" && !input.serverControlled)
          return yield* new PreviewControlRequiredError({ tabId: input.tabId });
        const updatedAt = yield* currentIsoTimestamp;
        if (isCurrent?.() === false) return { next: session, emit: null, result: undefined };
        const snapshot: PreviewSessionSnapshot = {
          ...session,
          navStatus: input.navStatus,
          canGoBack: input.canGoBack,
          canGoForward: input.canGoForward,
          viewport: session.viewport ?? FILL_PREVIEW_VIEWPORT,
          updatedAt,
        };
        const emit: PreviewEventDraft =
          input.navStatus._tag === "LoadFailed"
            ? {
                type: "failed",
                threadId: session.threadId,
                tabId: session.tabId,
                createdAt: snapshot.updatedAt,
                url: input.navStatus.url,
                title: input.navStatus.title,
                code: input.navStatus.code,
                description: input.navStatus.description,
                ...(input.navStatus.download === undefined
                  ? {}
                  : { download: input.navStatus.download }),
                canGoBack: input.canGoBack,
                canGoForward: input.canGoForward,
              }
            : {
                type: "navigated",
                threadId: session.threadId,
                tabId: session.tabId,
                createdAt: snapshot.updatedAt,
                snapshot,
              };
        return {
          next: snapshot,
          emit,
          result: undefined as void,
        };
      }),
    );
  });

  const markHeadless: PreviewManager["Service"]["markHeadless"] = Effect.fn(
    "PreviewManager.markHeadless",
  )(function* (input) {
    return yield* mutateExistingSession(
      input.threadId,
      input.tabId,
      Effect.fn("PreviewManager.markSessionHeadless")(function* (session) {
        const engineLabel = input.engineLabel ?? session.engineLabel;
        if (session.headless && engineLabel === session.engineLabel && !input.engine) {
          return { next: session, emit: null, result: undefined };
        }
        const snapshot: PreviewSessionSnapshot = {
          ...session,
          ...(input.desktop ? {} : { headless: true }),
          ...(input.engine
            ? { engine: input.engine, storeClass: input.storeClass, profileName: input.profileName }
            : {}),
          ...(engineLabel === undefined ? {} : { engineLabel }),
          updatedAt: yield* currentIsoTimestamp,
        };
        return {
          next: snapshot,
          emit: {
            type: "resized",
            threadId: session.threadId,
            tabId: session.tabId,
            createdAt: snapshot.updatedAt,
            snapshot,
          },
          result: undefined,
        };
      }),
    );
  });

  const markPrivate: PreviewManager["Service"]["markPrivate"] = Effect.fn(
    "PreviewManager.markPrivate",
  )(function* (input) {
    return yield* mutateExistingSession(
      input.threadId,
      input.tabId,
      Effect.fn("PreviewManager.markSessionPrivate")(function* (session) {
        if (input.isCurrent?.() === false || (!session.privateSignIn && !input.privateSignIn))
          return { next: session, emit: null, result: undefined };
        const { privateSignIn: _, ...rest } = session;
        const snapshot: PreviewSessionSnapshot = {
          ...rest,
          ...(input.privateSignIn ? { privateSignIn: true } : {}),
          ...(input.privateSignIn
            ? {}
            : {
                navStatus: input.navStatus ?? { _tag: "Idle" },
                canGoBack: input.canGoBack ?? false,
                canGoForward: input.canGoForward ?? false,
              }),
          updatedAt: yield* currentIsoTimestamp,
        };
        return {
          next: snapshot,
          emit: {
            type: "resized",
            threadId: session.threadId,
            tabId: session.tabId,
            createdAt: snapshot.updatedAt,
            snapshot,
          },
          result: undefined,
        };
      }),
    );
  });

  const announce: PreviewManager["Service"]["announce"] = Effect.fn("PreviewManager.announce")(
    function* (input) {
      return yield* mutateExistingSession(
        input.threadId,
        input.tabId,
        Effect.fn("PreviewManager.announceSession")(function* (session) {
          return {
            next: session,
            emit: {
              type: "resized",
              threadId: session.threadId,
              tabId: session.tabId,
              createdAt: yield* currentIsoTimestamp,
              snapshot: session,
            },
            result: undefined,
          };
        }),
      );
    },
  );

  const resize: PreviewManager["Service"]["resize"] = Effect.fn("PreviewManager.resize")(
    function* (input, viewerSessionId) {
      if (
        viewerSessionId !== undefined &&
        runtime?.mayOperate?.(input.threadId, input.tabId, viewerSessionId) === false
      )
        return yield* new PreviewControlRequiredError({ tabId: input.tabId });
      return yield* mutateExistingSession(
        input.threadId,
        input.tabId,
        Effect.fn("PreviewManager.resizeSession")(function* (session) {
          const updatedAt = yield* currentIsoTimestamp;
          const snapshot: PreviewSessionSnapshot = {
            ...session,
            viewport: input.viewport,
            updatedAt,
          };
          return {
            next: snapshot,
            emit: {
              type: "resized",
              threadId: session.threadId,
              tabId: session.tabId,
              createdAt: snapshot.updatedAt,
              snapshot,
            },
            result: metadata.snapshotFor(snapshot, viewerSessionId),
          };
        }),
      );
    },
  );

  const adjust: PreviewManager["Service"]["adjust"] = Effect.fn("PreviewManager.adjust")(
    function* (input, viewerSessionId) {
      if (
        viewerSessionId !== undefined &&
        runtime?.mayOperate?.(input.threadId, input.tabId, viewerSessionId) === false
      )
        return yield* new PreviewControlRequiredError({ tabId: input.tabId });
      // A reload needs a synchronous admission decision from the live tab. A
      // published settings event alone cannot tell the caller it was refused.
      if (input.reload) {
        if (!runtime || input.hardReload)
          return yield* new PreviewControlRequiredError({ tabId: input.tabId });
        yield* runtime.reload(input);
      }
      return yield* mutateExistingSession(
        input.threadId,
        input.tabId,
        Effect.fn("PreviewManager.adjustSession")(function* (session) {
          if (input.clear && session.storeClass === "managed-chrome")
            return yield* new PreviewControlRequiredError({ tabId: input.tabId });
          const updatedAt = yield* currentIsoTimestamp;
          const snapshot: PreviewSessionSnapshot = {
            ...session,
            ...(input.colorScheme === undefined ? {} : { colorScheme: input.colorScheme }),
            ...(input.zoomFactor === undefined ? {} : { zoomFactor: input.zoomFactor }),
            updatedAt,
          };
          const request =
            input.hardReload || input.clear
              ? {
                  request: {
                    ...(input.hardReload ? { hardReload: true } : {}),
                    ...(input.clear ? { clear: input.clear } : {}),
                  },
                }
              : {};
          return {
            next: snapshot,
            emit: {
              ...request,
              type: "resized",
              threadId: session.threadId,
              tabId: session.tabId,
              createdAt: snapshot.updatedAt,
              snapshot,
            },
            result: metadata.snapshotFor(snapshot, viewerSessionId),
          };
        }),
      );
    },
  );

  const close: PreviewManager["Service"]["close"] = Effect.fn("PreviewManager.close")(
    function* (input) {
      // The RPC requires preview:operate. Closing reveals no page data and must remain
      // possible after the session that claimed private sign-in has been lost.
      // Unload runs outside the state lock; tabs opened meanwhile belong to a later close.
      const current = yield* SynchronizedRef.get(stateRef);
      const targets = input.tabId
        ? [current.sessions.get(compositeKey(input.threadId, input.tabId))].filter(
            (entry): entry is PreviewSessionSnapshot => entry !== undefined,
          )
        : sessionsForThread(current, input.threadId);
      yield* Effect.forEach([...beforeClose], (handler) => handler(targets), { discard: true });
      const createdAt = yield* currentIsoTimestamp;
      yield* SynchronizedRef.modifyEffect(stateRef, (state) => {
        const eventsToEmit: PreviewEvent[] = [];
        const sessions = new Map(state.sessions);
        let revision = state.revision;
        for (const target of targets) {
          if (!sessions.delete(compositeKey(target.threadId, target.tabId))) continue;
          revision += 1;
          eventsToEmit.push({
            type: "closed",
            threadId: target.threadId,
            tabId: target.tabId,
            createdAt,
            serverEpoch,
            revision,
          });
        }
        if (eventsToEmit.length === 0) {
          return Effect.succeed([undefined, state] as const);
        }
        return Effect.as(
          Effect.forEach(eventsToEmit, (event) => PubSub.publish(eventsPubSub, event), {
            discard: true,
          }),
          [undefined, { sessions, revision }] as const,
        );
      });
    },
  );

  const list: PreviewManager["Service"]["list"] = Effect.fn("PreviewManager.list")(
    function* (input, viewerSessionId) {
      return yield* SynchronizedRef.get(stateRef).pipe(
        Effect.map((state): PreviewListResult => ({
          sessions: sessionsForThread(state, input.threadId)
            .map((snapshot) => currentProfile(metadata.snapshotFor(snapshot, viewerSessionId)))
            .toSorted((a, b) => a.updatedAt.localeCompare(b.updatedAt)),
          serverEpoch,
          revision: state.revision,
        })),
      );
    },
  );

  const requestReveal: PreviewManager["Service"]["requestReveal"] = Effect.fn(
    "PreviewManager.requestReveal",
  )(function* (input) {
    yield* mutateExistingSession(
      input.threadId,
      input.tabId,
      Effect.fn("PreviewManager.revealSession")(function* (session) {
        const snapshot = {
          ...session,
          reveal: true,
          revealRequest: {
            id: yield* random.uuidV4(),
            force: input.force,
          },
          updatedAt: yield* currentIsoTimestamp,
        };
        return {
          next: snapshot,
          emit: {
            type: "navigated" as const,
            threadId: session.threadId,
            tabId: session.tabId,
            createdAt: snapshot.updatedAt,
            snapshot,
          },
          result: undefined,
        };
      }),
    );
  });

  return PreviewManager.of({
    open,
    requestReveal,
    reportStatus,
    markHeadless,
    markPrivate,
    announce,
    resize,
    adjust,
    close,
    registerBeforeClose,
    registerRuntime,
    runtime: () => runtime,
    profileInUse: Effect.fn("PreviewManager.profileInUse")(function* (id: string) {
      const state = yield* SynchronizedRef.get(stateRef);
      return [...state.sessions.values()].some((session) => serverProfileId(session) === id);
    }),
    announceProfile: Effect.fn("PreviewManager.announceProfile")(function* (id: string) {
      const state = yield* SynchronizedRef.get(stateRef);
      for (const session of state.sessions.values()) {
        if (serverProfileId(session) === id)
          yield* announce({ threadId: ThreadId.make(session.threadId), tabId: session.tabId }).pipe(
            Effect.ignore,
          );
      }
    }),
    // Bind once per subscription. The projection still checks current ownership on every delivery.
    projectEventsFor: Effect.fn("PreviewManager.projectEventsFor")((viewer: string) =>
      Effect.succeed((event: PreviewEvent) => metadata.eventFor(event, viewer)),
    ),
    list,
    events,
    subscribeEvents: PubSub.subscribe(eventsPubSub),
  });
}).pipe(Effect.withSpan("PreviewManager.make"));

export const layer = Layer.effect(PreviewManager, make);
