import { ClientServerBuildLabels } from "./ClientServerBuildLabels";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import { InfoIcon } from "lucide-react";
import type { ReactNode } from "react";
import type { ComposerBannerStackItem } from "../../components/chat/ComposerBannerStack";
import {
  useVersionMismatchDismissals,
  resolveServerConfigClientUpdateNotice,
} from "../../versionSkew";
import type { ExactSourceTarget } from "./ExactSourceUpdateAction";
import { ProductionExactSourceUpdateAction } from "./ProductionExactSourceUpdateAction";
import { installPlanServices } from "../installStatus/services";
import { runningLaptop } from "../installStatus/useInstallPlan";

interface NoticeEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly serverConfig: Pick<ServerConfig, "environment"> | null;
}

export interface ClientUpdateBannerInput {
  readonly activeEnvironment: NoticeEnvironment | null | undefined;
  readonly automaticEnvironment: boolean;
  readonly eligibleEnvironments: readonly NoticeEnvironment[];
  /** Renders the qualified action for an older preview server; fixtures inject a synthetic host. */
  readonly renderExactSourceAction?: (target: ExactSourceTarget) => ReactNode;
}

function readReplacementMatch(target: ExactSourceTarget) {
  const binding = installPlanServices();
  if (binding === undefined) return undefined;
  const read = () => {
    if (installPlanServices() !== binding) return undefined;
    const snapshot = binding.store.get();
    if (snapshot.native?.current !== null || snapshot.native.last !== null) return undefined;
    return runningLaptop(snapshot, binding.services.now());
  };
  const laptop = read();
  if (
    laptop === undefined ||
    laptop.environmentId === target.environmentId ||
    laptop.target.sourceSha !== target.targetSource
  )
    return undefined;
  return {
    matchRunningGeneration: laptop.generation,
    readTargetSource: () => {
      const latest = read();
      return latest?.environmentId === laptop.environmentId &&
        latest.generation === laptop.generation
        ? latest.target.sourceSha
        : undefined;
    },
  };
}

const renderProductionAction = (target: ExactSourceTarget) => (
  <ProductionExactSourceUpdateAction
    {...target}
    readReplacementMatch={() => readReplacementMatch(target)}
  />
);

export function useClientUpdateBanners({
  activeEnvironment,
  automaticEnvironment,
  eligibleEnvironments,
  renderExactSourceAction = renderProductionAction,
}: ClientUpdateBannerInput): ComposerBannerStackItem[] {
  const [dismissed, setDismissed] = useVersionMismatchDismissals();
  const environments = automaticEnvironment
    ? eligibleEnvironments
    : activeEnvironment
      ? [activeEnvironment]
      : [];
  return environments.flatMap((environment): ComposerBannerStackItem[] => {
    const notice = resolveServerConfigClientUpdateNotice(environment.serverConfig);
    if (!notice) return [];
    const key = JSON.stringify([
      "jones-client-notice-v2",
      environment.environmentId,
      notice.kind,
      notice.clientVersion,
      notice.serverVersion,
      notice.clientSourceSha ?? null,
      notice.serverSourceSha ?? null,
      notice.clientBuildStartedAt ?? null,
      notice.serverBuildStartedAt ?? null,
    ]);
    if (dismissed.keys.includes(key)) return [];
    return [
      {
        id: key,
        variant: "default",
        group: "environment",
        icon: <InfoIcon />,
        title: `${environment.label}: ${notice.kind === "server-newer" ? "Client update available" : notice.kind === "client-newer" ? "Server update available" : "Preview build identity mismatch"}`,
        description: (
          <span className="break-words">
            <ClientServerBuildLabels builds={notice} />. {notice.hint}
          </span>
        ),
        // Only an older server gets an action toward this app's verified source.
        ...(notice.kind === "client-newer" && notice.clientSourceSha
          ? {
              actions: renderExactSourceAction({
                environmentId: environment.environmentId,
                label: environment.label,
                targetSource: notice.clientSourceSha,
              }),
            }
          : {}),
        dismissLabel: "Dismiss client version notice",
        onDismiss: () => {
          setDismissed((previous) => ({
            keys: previous.keys.includes(key) ? previous.keys : [...previous.keys, key],
          }));
        },
      },
    ];
  });
}
