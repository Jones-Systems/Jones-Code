import { type ReactNode, useRef, useState } from "react";
import {
  deviceHasRecoveryDuty,
  planHasLaptopRecoveryDuty,
} from "@t3tools/client-runtime/jones/install-plan";
import type {
  JonesInstallPlan,
  JonesInstallPlanRequest,
  JonesInstallPlanState,
} from "@t3tools/contracts/jones/installPlan";
import { Button } from "../../components/ui/button";
import type { InstallStatusStore } from "./panelUi";
import {
  confirmClosedPlan,
  hasPlanEnrollment,
  installPlanServices,
  readWritableTarget,
  requestInstallPlan,
  type InstallPlanBinding,
  type InstallPlanServices,
} from "./services";
import { useInstallPlan } from "./useInstallPlan";

type ManualCloseRequest = Extract<JonesInstallPlanRequest, { type: "close-after-manual-install" }>;
type DeviceObservation = ManualCloseRequest["devices"][number];
const REVIEW_LIFETIME_MS = 2 * 60_000;
const STATUS_BATCH_SIZE = 4;
type LaptopReview = NonNullable<JonesInstallPlanState["view"]["manualClose"]>;

function selectedDevices(plan: JonesInstallPlan) {
  return plan.devices.filter((device) => device.membership === "selected");
}

function buildDescription(observation: DeviceObservation) {
  const build =
    observation.kind === "unverified"
      ? "Couldn’t verify running build"
      : observation.build.source === undefined
        ? observation.build.version
        : `${observation.build.version} (${observation.build.source.sha.slice(0, 7)})`;
  return observation.directive === undefined
    ? build
    : `${build} · follower review for ${observation.directive.targetSource.slice(0, 7)}`;
}

async function reviewAndClose(
  binding: InstallPlanBinding | undefined,
  displayed: JonesInstallPlan,
  proof: LaptopReview,
  confirm?: InstallPlanServices["confirm"],
) {
  const planId = displayed.planId;
  const readStatus = binding?.services.readStatus;
  if (binding === undefined || readStatus === undefined)
    throw new Error("Manual install status is unavailable.");
  const { services, store } = binding;
  const selection = store.historySelection();
  const readCurrent = async () => {
    const { state, plan } = await readWritableTarget(binding, {
      planId,
      expectedRevision: displayed.revision,
    });
    const latest = state.view.manualClose;
    if (
      latest === undefined ||
      state.laptop.environmentId !== displayed.laptop.environmentId ||
      latest.activeGeneration !== proof.activeGeneration ||
      latest.laptop.version !== proof.laptop.version ||
      latest.laptop.sourceSha !== proof.laptop.sourceSha ||
      latest.laptop.sourceTree !== proof.laptop.sourceTree
    )
      throw new Error("This plan or the running Laptop build changed. Check Install status again.");
    return plan;
  };

  const initial = await readCurrent();
  if (planHasLaptopRecoveryDuty(initial) || initial.devices.some(deviceHasRecoveryDuty))
    throw new Error(
      "This plan still has outstanding work. Check the affected device before closing.",
    );
  const selected = selectedDevices(initial);
  const startedAt = services.now();
  const readDevice = async (
    device: JonesInstallPlan["devices"][number],
  ): Promise<DeviceObservation> => {
    const { environmentId } = device;
    const observed =
      device.route === "follower-operations"
        ? await services.observe(environmentId).catch(() => undefined)
        : undefined;
    const observedAt = services.now();
    const status = await readStatus(environmentId).catch(() => null);
    const source = status?.installedSource;
    const version = status?.currentVersion?.trim();
    const fleetStatus = observed?.fleetStatus;
    const directive =
      observed?.observation.freshness === "fresh" && hasPlanEnrollment(device, observed)
        ? fleetStatus?.follower?.planDirective
        : undefined;
    const sample = {
      environmentId,
      observedAt,
      ...(directive === undefined
        ? {}
        : {
            directive: { directiveId: directive.directiveId, targetSource: directive.targetSource },
          }),
    };
    if (status?.environmentId !== environmentId || !version || version.length > 128)
      return { ...sample, kind: "unverified" };
    return {
      ...sample,
      kind: "running",
      build: {
        version,
        ...(source === undefined ? {} : { source: { sha: source.sha, tree: source.tree } }),
      },
    };
  };
  const devices: DeviceObservation[] = [];
  for (let i = 0; i < selected.length; i += STATUS_BATCH_SIZE) {
    devices.push(...(await Promise.all(selected.slice(i, i + STATUS_BATCH_SIZE).map(readDevice))));
  }

  const review = await readCurrent();
  const { laptop, activeGeneration } = proof;
  const versions = devices.map(
    (observation, index) => `${selected[index]!.label}: ${buildDescription(observation)}`,
  );
  if (
    !(await (confirm ?? services.confirm)(
      [
        "Close this update plan after your manual install?",
        "",
        `Plan target: ${review.target.version} (${review.target.sourceSha.slice(0, 7)})`,
        `Laptop: ${laptop.version} (${laptop.sourceSha.slice(0, 7)})`,
        ...versions,
        "",
        "These observations are saved in Last update. Unstarted work in this plan ends here. Follower settings and installed builds stay as they are.",
      ].join("\n"),
    ))
  )
    return;

  if (installPlanServices() !== binding || services.now() - startedAt > REVIEW_LIFETIME_MS)
    throw new Error("The review expired. Check the devices again.");
  await readCurrent();
  const result = await requestInstallPlan(
    {
      type: "close-after-manual-install",
      planId,
      expectedRevision: review.revision,
      laptop,
      activeGeneration,
      devices,
    },
    binding,
  ).catch(() => undefined);
  await confirmClosedPlan(
    binding,
    planId,
    (closed) =>
      closed.manualClosure?.activeGeneration === activeGeneration &&
      closed.manualClosure.laptop.sourceSha === laptop.sourceSha &&
      closed.manualClosure.laptop.sourceTree === laptop.sourceTree &&
      closed.manualClosure.laptop.version === laptop.version,
    result,
  );
  if (store.historySelection() === selection)
    store.update({ open: false, showLast: true, historyPlanId: planId, previewSelection: [] });
}

export function ManualInstallClosure({
  store,
  plan,
  readOnly,
  confirm,
  children,
}: {
  readonly store: InstallStatusStore;
  readonly plan: JonesInstallPlan;
  readonly readOnly: boolean;
  readonly confirm?: InstallPlanServices["confirm"];
  readonly children?: ReactNode;
}) {
  const snapshot = useInstallPlan(store);
  const running = useRef(false);
  const [checking, setChecking] = useState(false);
  if (readOnly) {
    const recorded = plan.manualClosure;
    if (recorded === undefined) return null;
    return (
      <div className="space-y-1 px-2 py-2 text-2xs text-muted-foreground">
        <p className="font-medium text-sidebar-foreground">Closed after manual install</p>
        <p>
          Laptop: {recorded.laptop.version} ({recorded.laptop.sourceSha.slice(0, 7)})
        </p>
        {recorded.devices.map((observation) => (
          <p key={observation.environmentId}>
            {
              plan.devices.find((device) => device.environmentId === observation.environmentId)
                ?.label
            }
            : {buildDescription(observation)}
          </p>
        ))}
      </div>
    );
  }
  if (
    snapshot.native?.current?.planId !== plan.planId ||
    snapshot.native.view.manualClose === undefined
  )
    return null;
  const proof = snapshot.native.view.manualClose;
  return (
    <div className="space-y-1.5 px-2 pb-1">
      <div className="flex min-h-7 items-center">
        <Button
          size="micro"
          variant="ghost-muted"
          disabled={checking}
          onClick={() => {
            if (running.current) return;
            running.current = true;
            setChecking(true);
            store.update({ error: null });
            const binding = installPlanServices();
            void reviewAndClose(
              binding?.store === store ? binding : undefined,
              plan,
              proof,
              confirm,
            )
              .catch((error: unknown) =>
                store.update({
                  error:
                    error instanceof Error
                      ? error.message
                      : "Manual install status could not be verified.",
                }),
              )
              .finally(() => {
                running.current = false;
                setChecking(false);
              });
          }}
        >
          {checking ? "Checking installed versions…" : "I installed manually"}
        </Button>
      </div>
      {children}
    </div>
  );
}
