import { useSyncExternalStore } from "react";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ReviewState } from "@t3tools/client-runtime/jones/remoteAdmission/controller";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import {
  retryReviewCapabilities,
  reviewCapabilitiesProbeState,
  reviewControllersFor,
  reviewSupportKnownMissing,
  subscribeReviewCapabilitiesProbe,
  useReviewRegistry,
} from "./reviewRuntime";
import { hasTerminalLoadFailure, type AdmissionState } from "./store";
import { admissionStoreFor } from "./useAdmission";

/** Whether this session can manage a receiver's screening. This computer counts until refused. */
const managesScreening = (
  review: Pick<ReviewState, "capabilities"> | null,
  admission: Pick<AdmissionState, "loadFailure" | "snapshot">,
  isLocal: boolean,
) =>
  review?.capabilities
    ? review.capabilities.canDecide
    : !hasTerminalLoadFailure(admission) && (isLocal || admission.snapshot !== null);

/** One Refresh and one order for every receiver in the section: manageable computers first. */
export function useScreeningReceivers(environmentIds: readonly EnvironmentId[]) {
  const registryRevision = useReviewRegistry();
  const localId = useAtomValue(localEnvironmentIdAtom);
  const receivers = reviewControllersFor(environmentIds, registryRevision).map(
    (controller, index) => {
      const environmentId = environmentIds[index]!;
      const store = admissionStoreFor(environmentId);
      const manages = () =>
        managesScreening(
          controller?.getSnapshot() ?? null,
          store.getSnapshot(),
          environmentId === localId,
        );
      return { environmentId, controller, store, manages };
    },
  );
  const source = {
    subscribe: (listener: () => void) => {
      const stops = [
        subscribeReviewCapabilitiesProbe(listener),
        ...receivers.flatMap(({ controller, store }) => [
          store.subscribe(listener),
          ...(controller ? [controller.subscribe(listener)] : []),
        ]),
      ];
      return () => {
        for (const stop of stops) stop();
      };
    },
    getSnapshot: () => {
      const busy = receivers.some(({ store }) => store.getSnapshot().busy);
      const loading = receivers.some(
        ({ environmentId, controller, store, manages }) =>
          reviewCapabilitiesProbeState(environmentId) === "pending" ||
          (controller && !manages()
            ? controller.getSnapshot().loading
            : store.getSnapshot().loading),
      );
      const managed = receivers.map(({ manages }) => (manages() ? "1" : "0")).join("");
      return `${busy ? "saving" : loading ? "loading" : "idle"}:${managed}`;
    },
  };
  const [activity, managed = ""] = useSyncExternalStore(source.subscribe, source.getSnapshot).split(
    ":",
  );
  const manageable = environmentIds.filter((_, index) => managed[index] === "1");
  return {
    activity: activity as "saving" | "loading" | "idle",
    manageable,
    elsewhere: environmentIds.filter((_, index) => managed[index] !== "1"),
    refresh: () => {
      for (const { environmentId, controller, store, manages } of receivers) {
        const probeState = reviewCapabilitiesProbeState(environmentId);
        const retryReconnectProbe =
          controller !== null &&
          probeState === "failed" &&
          !reviewSupportKnownMissing(environmentId);
        if (controller && !manages()) {
          if (retryReconnectProbe) retryReviewCapabilities(environmentId);
          else void controller.load();
          continue;
        }
        const canRetryV2 = !controller && !reviewSupportKnownMissing(environmentId);
        if (canRetryV2 || retryReconnectProbe) retryReviewCapabilities(environmentId);
        if (manages() || !canRetryV2 || probeState === null) {
          void store.refresh();
        }
      }
    },
  };
}
