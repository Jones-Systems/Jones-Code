import { useEffect } from "react";
import { useGT } from "gt-react";
import type { ReviewState } from "@t3tools/client-runtime/jones/remoteAdmission/controller";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { Badge } from "../../components/ui/badge";
import { SettingsRow } from "../../components/settings/settingsLayout";
import type { ReviewCapabilitiesProbeState, reviewControllerFor } from "./reviewRuntime";
import { hasTerminalLoadFailure, type AdmissionState } from "./store";

export type ScreeningStatus = "on" | "off" | "checking" | "offline" | "unread" | "unreported";

/**
 * What this session may say about a receiver whose screening it cannot manage. A missing answer is
 * never "off": that would claim requests start unscreened.
 */
export function screeningStatus(
  phase: EnvironmentConnectionPhase | undefined,
  review: Pick<ReviewState, "capabilities" | "loadFailed" | "loading"> | null,
  legacy: Pick<AdmissionState, "loadFailure"> | null,
  probeState: ReviewCapabilitiesProbeState = null,
): ScreeningStatus {
  if (phase === "connecting") return "checking";
  if (phase !== "connected") return "offline";
  if (review) {
    if (review.capabilities) return review.capabilities.screening ?? "unreported";
    if (review.loading) return "checking";
    if (review.loadFailed || probeState === "failed") return "unread";
    return "checking";
  }
  if (probeState === "pending") return "checking";
  if (probeState === "failed") return "unread";
  if (!legacy?.loadFailure) return "checking";
  return hasTerminalLoadFailure(legacy) ? "unreported" : "unread";
}

export function ScreeningStatusRow({
  computer,
  status,
}: {
  readonly computer: string;
  readonly status: ScreeningStatus;
}) {
  const gt = useGT();
  const [badge, description] = {
    on: [gt`On`, gt`Incoming requests are screened.`],
    off: [gt`Off`, gt`Incoming requests are not screened.`],
    checking: [gt`Checking…`, gt`Checking screening on ${{ computer }}.`],
    offline: [gt`Offline`, gt`Can't reach ${{ computer }}. Reconnect to check screening.`],
    unread: [
      gt`Unavailable`,
      gt`Couldn't check screening on ${{ computer }}. Refresh to try again.`,
    ],
    unreported: [
      gt`Unavailable`,
      gt`${{ computer }} didn't report its screening status. Update it or check there.`,
    ],
  }[status];
  return (
    <SettingsRow
      title={<bdi>{computer}</bdi>}
      description={<span role="status">{description}</span>}
      control={
        <Badge variant={status === "on" ? "success" : "outline"} size="sm">
          {badge}
        </Badge>
      }
    />
  );
}

/** Reads the status again each time Settings opens; the receiver sends no updates to this session. */
export function ReportedScreening({
  computer,
  controller,
  phase,
  review,
  probeState = null,
}: {
  readonly computer: string;
  readonly controller: NonNullable<ReturnType<typeof reviewControllerFor>>;
  readonly phase: EnvironmentConnectionPhase | undefined;
  readonly review: ReviewState;
  readonly probeState?: ReviewCapabilitiesProbeState;
}) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Refresh the controller-owned status when this row appears; a non-owner session has no change feed.
  useEffect(() => {
    void controller.load();
  }, [controller]);
  return (
    <ScreeningStatusRow
      computer={computer}
      status={screeningStatus(phase, review, null, probeState)}
    />
  );
}
