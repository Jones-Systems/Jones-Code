import { useEffect } from "react";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { createCanonicalReviewClient } from "@t3tools/client-runtime/jones/remoteAdmission/adapter";
import { normalizeRemoteAdmissionError } from "@t3tools/client-runtime/jones/remote-admission";
import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  readEnvironment,
  useEnvironments,
  type EnvironmentPresentation,
} from "../../state/environments";
import {
  fallBackToLegacyReview,
  installReviewClient,
  restoreReviewSupport,
  retainedReviewControllerFor,
  reviewCapabilitiesRetry,
  reviewControllerFor,
  setReviewCapabilitiesProbeState,
  useReviewCapabilitiesRetry,
} from "./reviewRuntime";
import { createReviewTransport } from "./reviewTransport";
import { admissionStoreFor, hasLegacyReviewBarrier } from "./useAdmission";

/** Capability discovery uses the existing authenticated environment runtime.
 * Reconnection/configuration events and explicit Refresh own refresh; no feature-level retry timer.
 */
function ReceiverClient({ environment }: { environment: EnvironmentPresentation }) {
  const {
    environmentId,
    entry,
    connection: { phase },
    serverConfig,
  } = environment;
  const stateAtom = environmentCatalog.stateAtom(environmentId);
  const generation = useAtomValue(
    stateAtom,
    (state) => AsyncResult.getOrElse(state, () => null)?.generation,
  );
  const retryNonce = useReviewCapabilitiesRetry(environmentId);
  const version = serverConfig?.environment.serverVersion;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Bind capability discovery to the mounted authenticated connection/configuration and fence its pending reply when that binding changes or unmounts.
  useEffect(() => {
    if (phase !== "connected") {
      setReviewCapabilitiesProbeState(environmentId, null);
      return;
    }
    let current = true;
    const isCurrent = () => {
      const latest = readEnvironment(environmentId);
      const connection = AsyncResult.getOrElse(appAtomRegistry.get(stateAtom), () => null);
      return (
        current &&
        reviewCapabilitiesRetry(environmentId) === retryNonce &&
        latest?.entry === entry &&
        latest.serverConfig?.environment.serverVersion === version &&
        connection?.phase === "connected" &&
        connection.generation === generation
      );
    };
    const unsupported = () => {
      if (!isCurrent()) return;
      if (fallBackToLegacyReview(environmentId)) void admissionStoreFor(environmentId).refresh();
      else void reviewControllerFor(environmentId)?.load();
    };
    setReviewCapabilitiesProbeState(environmentId, "pending");
    const client = createCanonicalReviewClient(createReviewTransport(environmentId));
    void client
      .capabilities()
      .then((capabilities) => {
        if (!isCurrent()) return;
        setReviewCapabilitiesProbeState(environmentId, null);
        if (!capabilities.features.has("reviewV2")) {
          unsupported();
          return;
        }
        if (hasLegacyReviewBarrier(environmentId)) {
          if (!retainedReviewControllerFor(environmentId)) restoreReviewSupport(environmentId);
          return;
        }
        if (retainedReviewControllerFor(environmentId)) restoreReviewSupport(environmentId);
        else installReviewClient(environmentId, client);
        const controller = reviewControllerFor(environmentId);
        void controller?.load();
        void controller?.watchResults();
      })
      .catch((error: unknown) => {
        if (!isCurrent()) return;
        // Only the capabilities endpoint can establish that V2 is unsupported.
        if (normalizeRemoteAdmissionError(error).kind === "unsupported") {
          unsupported();
          return;
        }
        setReviewCapabilitiesProbeState(environmentId, "failed");
      });
    return () => {
      current = false;
      setReviewCapabilitiesProbeState(environmentId, null);
      retainedReviewControllerFor(environmentId)?.invalidateConnection();
    };
  }, [environmentId, entry, phase, version, stateAtom, generation, retryNonce]);
  return null;
}
export function ReviewClientsCoordinator() {
  const { environments } = useEnvironments();
  return environments.map((environment) => (
    <ReceiverClient key={environment.environmentId} environment={environment} />
  ));
}
