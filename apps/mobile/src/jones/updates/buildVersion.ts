import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import type { JonesUpdateState } from "@t3tools/contracts/jones/jonesUpdates";
import { jonesBuildLabel, type JonesBuildRef } from "@t3tools/shared/jones/buildTime";

export const JONES_PRODUCT_NAME = "Jones Code";

export function mobileJonesBuildRef(
  version: string,
  environment: ExecutionEnvironmentDescriptor | undefined,
  state: JonesUpdateState | null,
): JonesBuildRef {
  if (version === environment?.serverVersion)
    return {
      version,
      startedAt: environment.jonesBuildStartedAt,
      sourceSha: environment.jonesSource?.sha,
    };
  if (version === state?.currentVersion)
    return {
      version,
      startedAt: state.currentBuildStartedAt,
      sourceSha: state.installedSource?.sha,
    };
  if (version === state?.provenance?.version)
    return {
      version,
      startedAt: state.provenance.buildStartedAt,
      sourceSha: state.provenance.sourceSha,
    };
  return { version };
}

export function mobileJonesBuildDescription(ref: JonesBuildRef): string {
  const label = jonesBuildLabel(ref);
  return label.text === ref.version ? ref.version : `${label.text} (${ref.version})`;
}

/** Wait for positive identity before consulting a release feed. An outdated host
 * can only be identified by its separately requested descriptor. */
export function mobileUpdateKind(
  environment:
    | Pick<ExecutionEnvironmentDescriptor, "jonesSource" | "jonesBuildStartedAt">
    | undefined,
  observation: import("@t3tools/client-runtime/jones/updates").JonesUpdateObservation,
) {
  if (environment?.jonesSource || environment?.jonesBuildStartedAt || observation.state !== null)
    return "jones";
  return observation.freshness === "unsupported" ? "upstream" : "pending";
}
