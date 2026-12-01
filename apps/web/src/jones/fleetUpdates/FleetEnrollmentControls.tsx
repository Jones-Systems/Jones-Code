import { useEffect, useRef, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import type { FleetHostStatus } from "@t3tools/contracts/jones/fleet-updates";
import {
  VERIFIED_LAPTOP_MAX_AGE_MS,
  verifiedRunningLaptop,
} from "@t3tools/contracts/jones/installPlan";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import { useGT } from "gt-react";
import { useNowAfter } from "../../hooks/useDeadline";
import { runtime } from "../../lib/runtime";
import { FleetEnrollmentStatus, type FleetHostReadiness } from "./FleetEnrollmentStatus";
import { describeFollower } from "./followerStatus";
import { fleetPublication } from "./publicationState";
import { refreshFleetFollower } from "./FleetController";
import {
  describePublication,
  describePublicationReceipt,
  selectPublicationReceipt,
} from "./publicationStatus";
import {
  fleetDesktopState,
  fleetDisablements,
  fleetHost,
  fleetStatusError,
  reconcileFleetDisablement,
  refreshFleetDesktopState,
} from "./runtime";

interface FleetEnrollmentControlsProps {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

export function FleetEnrollmentControls(props: FleetEnrollmentControlsProps) {
  return <FleetEnrollmentControlsForHost key={props.environmentId} {...props} />;
}

function FleetEnrollmentControlsForHost({ environmentId, label }: FleetEnrollmentControlsProps) {
  const gt = useGT();
  const state = useAtomValue(fleetDesktopState);
  const storageError = useAtomValue(fleetStatusError);
  const publication = useAtomValue(fleetPublication);
  const disablement = useAtomValue(fleetDisablements)?.get(environmentId);
  const laptop = publication?.laptop;
  const observedAt = Date.parse(laptop?.observedAt ?? "");
  const now = useNowAfter(
    Number.isFinite(observedAt) ? observedAt + VERIFIED_LAPTOP_MAX_AGE_MS : null,
  );
  const runningSource =
    laptop === undefined
      ? undefined
      : verifiedRunningLaptop(laptop, laptop.environmentId, now)?.target.sourceSha;
  const enrollment = state?.enrollments.find((entry) => entry.environmentId === environmentId);
  const [status, setStatus] = useState<FleetHostStatus | null>(null);
  const [statusObservedAt, setStatusObservedAt] = useState<string>();
  const statusRequest = useRef(0);
  const [message, setMessage] = useState<string>();
  const [statusUnavailable, setStatusUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [continueThreads, setContinueThreads] = useState(false);
  const supported = window.desktopBridge?.fleetUpdates !== undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read fleet enrollment status through the desktop bridge and ignore responses after the controls retire.
  useEffect(() => {
    if (!supported) return;
    let cancelled = false;
    const request = ++statusRequest.current;
    void Promise.all([refreshFleetDesktopState(), fleetHost(environmentId, { action: "status" })])
      .then(([, next]) => {
        if (!cancelled && request === statusRequest.current) {
          setStatus(next);
          setStatusObservedAt(new Date().toISOString());
          setStatusUnavailable(false);
        }
      })
      .catch(() => {
        if (!cancelled && request === statusRequest.current) {
          setStatusUnavailable(true);
          setStatusObservedAt(new Date().toISOString());
        }
      });
    return () => {
      cancelled = true;
      statusRequest.current++;
    };
  }, [environmentId, supported]);
  if (!supported) return null;
  const latest = state?.campaigns
    .flatMap((campaign) => campaign.members.map((member) => ({ campaign, member })))
    .findLast((entry) => entry.member.enrollment.environmentId === environmentId);
  const observedOff = enrollment?.enabled === false;
  const offObservation =
    observedOff && disablement?.enrollmentId === enrollment.enrollmentId ? disablement : undefined;
  const hostStatus =
    offObservation !== undefined &&
    (statusUnavailable ||
      statusObservedAt === undefined ||
      offObservation.observedAt >= statusObservedAt)
      ? offObservation.status
      : status;
  const hostEnrollment = hostStatus?.enrollment;
  const disabling =
    observedOff &&
    (hostStatus === null ||
      (hostEnrollment?.enabled === true &&
        hostEnrollment.enrollmentId === enrollment.enrollmentId));
  const differentEnrollment =
    !enrollment?.enabled &&
    hostEnrollment?.enabled === true &&
    hostEnrollment.enrollmentId !== enrollment?.enrollmentId;
  const qualified =
    hostStatus?.operationProtocol === 1 &&
    hostStatus.update?.capability.install === true &&
    hostStatus.update.capability.download &&
    hostStatus.update.installedSource !== undefined;
  const toggle = async () => {
    const bridge = window.desktopBridge?.fleetUpdates;
    if (bridge === undefined) return;
    const request = ++statusRequest.current;
    setBusy(true);
    setMessage(undefined);
    let offSaved = false;
    await (async () => {
      if (enrollment?.enabled) {
        // Stop local automatic dispatch before contacting an offline host.
        const disabled = { ...enrollment, enabled: false };
        await bridge({ action: "enroll", enrollment: disabled });
        offSaved = true;
        await refreshFleetDesktopState();
        const next = await reconcileFleetDisablement(disabled);
        if (request !== statusRequest.current || next === undefined) return;
        setStatus(next);
        setStatusObservedAt(new Date().toISOString());
        setStatusUnavailable(false);
        setMessage(undefined);
      } else {
        const fresh = await fleetHost(environmentId, { action: "status" });
        const selected = {
          enrollmentId: await runtime.runPromise(
            SecureRandom.SecureRandom.pipe(Effect.flatMap((crypto) => crypto.uuidV4())),
          ),
          environmentId,
          enabled: true,
          continueRunningThreads: continueThreads,
        };
        const next = await fleetHost(environmentId, {
          action: "enroll",
          input: {
            enrollment: selected,
            expectedEnrollmentId: fresh.enrollment?.enrollmentId ?? null,
          },
        });
        if (next.enrollment?.enrollmentId !== selected.enrollmentId)
          throw new Error("Host enrollment was not confirmed.");
        await bridge({ action: "enroll", enrollment: selected });
        await refreshFleetDesktopState();
        if (request !== statusRequest.current) return;
        setStatus(next);
        setStatusObservedAt(new Date().toISOString());
        setStatusUnavailable(false);
        setMessage(
          gt(
            "Automatic updates on. This host follows verified builds reported by this laptop. Builds installed through Install status use that plan’s host selection and review.",
          ),
        );
      }
    })()
      .catch(() => {
        if (request !== statusRequest.current) return;
        if (offSaved) {
          setStatusUnavailable(true);
          setStatusObservedAt(new Date().toISOString());
        } else {
          setMessage(
            enrollment?.enabled
              ? gt(
                  "The laptop could not confirm that it saved the shutoff. Refresh before retrying.",
                )
              : gt(
                  "Enrollment wasn’t confirmed and saved, so no automatic update was started. Refresh before retrying.",
                ),
          );
        }
      })
      .finally(() => {
        if (request === statusRequest.current) setBusy(false);
      });
  };
  const latestReceipt = selectPublicationReceipt(enrollment, publication?.hosts, {
    status,
    observedAt: statusObservedAt,
    unavailable: statusUnavailable,
  });
  const hostUnavailable =
    latestReceipt === undefined
      ? statusUnavailable &&
        (offObservation === undefined ||
          (statusObservedAt !== undefined && statusObservedAt > offObservation.observedAt))
      : latestReceipt.outcome === "unknown" && latestReceipt.failure === "unreachable";
  const readiness: FleetHostReadiness = hostUnavailable
    ? "unavailable"
    : hostStatus === null
      ? "loading"
      : qualified
        ? "qualified"
        : "setup-required";
  const follower = latestReceipt?.outcome === "unknown" ? undefined : latestReceipt?.follower;
  const publicationNotice = enrollment?.enabled
    ? [
        describePublication(publication?.publication, runningSource),
        describePublicationReceipt(label, latestReceipt, runningSource),
      ].join(" ")
    : undefined;
  return (
    <FleetEnrollmentStatus
      label={label}
      enrolled={enrollment?.enabled === true}
      disabling={disabling}
      differentEnrollment={differentEnrollment}
      readiness={readiness}
      follower={
        enrollment?.enabled === true && follower !== undefined
          ? describeFollower(follower)
          : undefined
      }
      campaign={
        latest === undefined
          ? undefined
          : {
              laptopPhase: latest.campaign.phase,
              hostPhase: latest.member.phase,
              ...(latest.member.reason ? { reason: latest.member.reason } : {}),
            }
      }
      notice={[storageError ?? message, publicationNotice].filter(Boolean).join(" ")}
      continueThreads={continueThreads}
      busy={busy}
      onContinueThreadsChange={setContinueThreads}
      onToggle={() => void toggle()}
      onRefresh={() => {
        const request = ++statusRequest.current;
        setBusy(true);
        void (async () => {
          if (enrollment?.enabled === false) return reconcileFleetDisablement(enrollment);
          if (enrollment?.enabled) await refreshFleetFollower(enrollment);
          else await refreshFleetDesktopState();
          return fleetHost(environmentId, { action: "status" });
        })()
          .then((next) => {
            if (request !== statusRequest.current || next === undefined) return;
            setStatus(next);
            setStatusObservedAt(new Date().toISOString());
            setStatusUnavailable(false);
            setMessage(undefined);
          })
          .catch(() => {
            if (request === statusRequest.current) {
              setStatusUnavailable(true);
              setStatusObservedAt(new Date().toISOString());
            }
          })
          .finally(() => {
            if (request === statusRequest.current) setBusy(false);
          });
      }}
    />
  );
}
