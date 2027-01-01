import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { makeReportLanes } from "@t3tools/client-runtime/jones/activity/report-lanes";
import { BackgroundActivity, request } from "@t3tools/client-runtime/rpc";
import type { BackgroundScope, ClientActivityReportInput } from "@t3tools/contracts/background";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AppState } from "react-native";

import * as MobileStorage from "../persistence/mobile-storage";

export const appState: BackgroundActivity.AppStateSource = {
  current: () => AppState.currentState,
  onChange: (listener) => {
    const subscription = AppState.addEventListener("change", listener);
    return () => subscription.remove();
  },
};

const REPORT_INTERVAL_MS = 25_000;
const LEASE_TTL_MS = 45_000;
const BASELINE_SCOPES: ReadonlyArray<BackgroundScope> = [{ type: "provider-status" }];

const clientId = MobileStorage.MobileStorage.pipe(
  Effect.flatMap((storage) => storage.loadOrCreateAgentAwarenessDeviceId),
  Effect.map((deviceId) => `mobile-${deviceId}`),
  Effect.orElseSucceed(() => "ephemeral-mobile-client"),
);

const activity = BackgroundActivity.makeBackgroundActivity({
  clientKind: "mobile",
  clientId,
  appState,
});

function normalizeAppState(
  state: string | null | undefined,
): NonNullable<ClientActivityReportInput["appState"]> {
  if (state === "active" || state === "inactive" || state === "background") return state;
  return "unknown";
}

// Control Center, alerts, and the app switcher leave the app on screen as `inactive`.
function isForeground(state: string | null | undefined): boolean {
  return state === "active" || state === "inactive";
}

export const layerObserver = activity.layerObserver;
export const observeMobileBackgroundActivitySubscription = activity.observeSubscription;

/**
 * Jones reporter. It keeps the shared observer and retained scopes, and sends each environment's
 * report through its own replaceable lane, so one stalled environment never delays another's
 * app-state change or cadence renewal. Retained scopes keep the lease renewing in the background.
 */
export const layerReporter = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const getClientId = yield* Effect.cached(clientId);
    const reportRequests = yield* Queue.sliding<void>(1);
    const requestReport = () => Queue.offerUnsafe(reportRequests, undefined);
    // Android pauses JS timers in the background, so a debounced report would wait for the next
    // foreground, and hosts would keep treating this device as visible until its lease ends.
    const backgroundReports = yield* Queue.sliding<void>(1);
    let appState: string | null | undefined = AppState.currentState;

    const lanes = yield* makeReportLanes(
      (environmentId: EnvironmentId, report: ClientActivityReportInput) =>
        registry.run(environmentId, request(WS_METHODS.serverReportClientActivity, report)),
    );
    const report = Effect.gen(function* () {
      const entries = yield* SubscriptionRef.get(registry.entries);
      if (entries.size === 0) return;
      const resolvedClientId = yield* getClientId;
      const observedAtMs = yield* Clock.currentTimeMillis;
      const foreground = isForeground(appState);
      yield* Effect.forEach(
        entries.keys(),
        (environmentId) =>
          lanes.submit(environmentId as EnvironmentId, {
            environmentId: environmentId as EnvironmentId,
            clientId: resolvedClientId,
            clientKind: "mobile",
            visible: foreground,
            focused: foreground,
            recentlyInteracted: foreground,
            appState: normalizeAppState(appState),
            scopes: [
              ...BASELINE_SCOPES,
              ...activity.retainedScopes(environmentId as EnvironmentId),
            ],
            ttlMs: LEASE_TTL_MS,
            observedAt: DateTime.makeUnsafe(observedAtMs),
          }),
        { concurrency: "unbounded", discard: true },
      );
    }).pipe(Effect.withSpan("mobile.backgroundActivity.report"));

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const removeScopeListener = activity.onRetainedScopesChange(requestReport);
        const subscription = AppState.addEventListener("change", (nextState) => {
          const changed = isForeground(appState) !== isForeground(nextState);
          appState = nextState;
          if (!changed) return;
          if (nextState === "background") {
            Queue.offerUnsafe(backgroundReports, undefined);
          } else {
            requestReport();
          }
        });
        return { removeScopeListener, subscription };
      }),
      ({ removeScopeListener, subscription }) =>
        Effect.sync(() => {
          removeScopeListener();
          subscription.remove();
        }),
    );
    yield* SubscriptionRef.changes(registry.entries).pipe(
      Stream.runForEach((entries) =>
        lanes.retain(entries.keys()).pipe(Effect.andThen(Effect.sync(requestReport))),
      ),
      Effect.forkScoped,
    );
    yield* Stream.fromQueue(reportRequests).pipe(
      Stream.debounce("250 millis"),
      Stream.runForEach(() => report),
      Effect.forkScoped,
    );
    yield* Stream.fromQueue(backgroundReports).pipe(
      Stream.runForEach(() => report),
      Effect.forkScoped,
    );
    yield* Effect.sync(() => {
      const entries = SubscriptionRef.getUnsafe(registry.entries);
      const hasRetainedScopes = [...entries.keys()].some(
        (environmentId) => activity.retainedScopes(environmentId as EnvironmentId).length > 0,
      );
      if (isForeground(appState) || hasRetainedScopes) requestReport();
    }).pipe(Effect.repeat(Schedule.spaced(`${REPORT_INTERVAL_MS} millis`)), Effect.forkScoped);
  }),
);
