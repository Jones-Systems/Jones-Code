import type { JonesInstallPlanState } from "@t3tools/contracts/jones/installPlan";
import type { JonesUpdateProvenance } from "@t3tools/contracts/jones/jonesUpdates";

export function parseMigrationSeconds(value: string) {
  const seconds = Number(value);
  return /^\d+$/.test(value) && seconds >= 1 && seconds <= 1800 ? seconds : undefined;
}

// The native draft belongs to one outgoing Laptop generation and one incoming artifact.
export function migrationReview(state: JonesInstallPlanState, build?: JonesUpdateProvenance) {
  if (state.view.migrationLimit !== 1) return undefined;
  const pending = state.current === null ? state.view.pendingMigration : undefined;
  const target = pending?.target;
  const generation = state.laptop.activeGeneration;
  const seconds =
    pending &&
    target &&
    build &&
    pending.environmentId === state.laptop.environmentId &&
    pending.generation === generation &&
    target.repository === build.repository &&
    target.laptopArtifactId === build.artifactId &&
    target.version === build.version &&
    target.sourceSha === build.sourceSha &&
    target.sourceTree === build.sourceTree
      ? pending.migrationSeconds
      : undefined;
  return {
    seconds,
    key: JSON.stringify([generation, seconds, state.documentRevision]),
  };
}

export function migrationBinding(state: JonesInstallPlanState) {
  const generation = state.laptop.activeGeneration;
  return state.view.migrationLimit === 1 &&
    generation !== undefined &&
    state.documentRevision !== undefined
    ? { migrationBinding: { generation, documentRevision: state.documentRevision } }
    : {};
}

export function migrationRequest(options?: {
  readonly migrationSeconds?: number;
  readonly extendedMigration?: boolean;
}) {
  if (options?.migrationSeconds !== undefined) {
    if (parseMigrationSeconds(String(options.migrationSeconds)) === undefined)
      throw new Error("Enter a whole number of seconds from 1 to 1800.");
    return { migrationSeconds: options.migrationSeconds };
  }
  return options?.extendedMigration ? { extendedMigration: true } : {};
}
