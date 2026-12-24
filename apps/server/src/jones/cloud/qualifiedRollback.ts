import {
  SERVICE_LAUNCHER_PROTOCOL,
  type ServiceLauncherContext,
} from "../../cloud/serviceProtocol.ts";

/**
 * Jones main previews install only through the qualified flow, whose launcher restores its paired
 * backup while it owns the stopped home. Upstream's launcher-version floor covers the unqualified
 * rollback, so it must not refuse a qualified install.
 */
export const rollsBackQualified = (input: {
  readonly launcher: ServiceLauncherContext;
  readonly launcherProtocol: number;
  readonly targetVersion: string;
}): boolean =>
  input.targetVersion.includes("-preview.") &&
  input.launcherProtocol === SERVICE_LAUNCHER_PROTOCOL &&
  input.launcher.protocol === SERVICE_LAUNCHER_PROTOCOL &&
  input.launcher.qualifiedUpdatesProtocol === 1 &&
  input.launcher.qualifiedRecoveryProtocol === 1;
