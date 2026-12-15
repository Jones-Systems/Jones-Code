import { T, useGT, Var } from "gt-react";
import { useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts";
import type { JonesUpdateProvenance } from "@t3tools/contracts/jones/jonesUpdates";
import type { UpdateEverythingRow } from "../../components/sidebar/updateEverything.logic";
import { Checkbox } from "../../components/ui/checkbox";
import { type JonesBulkInstallOptions, retainedRecoveryIssue, selectionFor } from "./entrypoints";
import { migrationReview } from "./migrationLimit";
import type { InstallStatusSnapshot } from "./panelUi";

export function bulkReviewKey(
  build: Pick<JonesUpdateProvenance, "artifactId" | "version" | "sourceSha" | "sourceTree">,
  laptopId: EnvironmentId,
  machines: readonly { environmentId: EnvironmentId; automatic: boolean }[],
  rows: readonly UpdateEverythingRow[],
) {
  return JSON.stringify([
    build.artifactId,
    build.version,
    build.sourceSha,
    build.sourceTree,
    laptopId,
    machines.map(({ environmentId }) => environmentId).sort(),
    machines
      .filter(({ automatic }) => automatic)
      .map(({ environmentId }) => environmentId)
      .sort(),
    rows
      .filter((row) => row.jonesHandoffNotice || row.skipped)
      .map((row) => row.environmentId)
      .sort(),
  ]);
}

export function useJonesBulkReview(
  build: JonesUpdateProvenance | undefined,
  status: InstallStatusSnapshot,
  rows: readonly UpdateEverythingRow[],
) {
  const gt = useGT();
  const [draft, setDraft] = useState<{ key: string; options: JonesBulkInstallOptions }>();
  const native = status.native;
  const laptopId = native?.laptop.environmentId;
  if (!build || !laptopId || native?.view.laptopAutoInstall !== 1) {
    if (draft) setDraft(undefined);
    return undefined;
  }
  const machines = [{ environmentId: laptopId, label: gt`Laptop`, automatic: true }];
  // Keep provider work in the shared table, even on a deselected Jones machine.
  const remainingRows = rows.map((row) => {
    if (!row.jonesHandoffNotice) return row;
    const { environmentId } = row;
    const remaining = { ...row, jonesHandoffNotice: null };
    if (environmentId === null || environmentId === laptopId) return remaining;
    const device = status.devices.find((item) => item.environmentId === environmentId);
    const issue = retainedRecoveryIssue(native, environmentId);
    if (
      issue ||
      !device ||
      device.observation.state?.environmentId !== environmentId ||
      !selectionFor(device)
    ) {
      return {
        ...remaining,
        skipped:
          issue ??
          device?.observation.message ??
          (device?.canOperate === false
            ? gt`No update permission`
            : gt`Waiting for verified update access`),
      };
    }
    machines.push({ environmentId, label: row.label, automatic: native.view.autoInstall === 1 });
    return remaining;
  });
  // The Laptop migration limit is edited on Laptop's Install status details. This review
  // only binds whatever limit native state holds, including one set from the CLI.
  const migration = migrationReview(native, build);
  const key = JSON.stringify([
    bulkReviewKey(build, laptopId, machines, rows),
    build.buildStartedAt,
    migration?.key,
  ]);
  const automatic = new Set(
    machines.filter((machine) => machine.automatic).map((machine) => machine.environmentId),
  );
  // A review is local to this exact release and membership, including across A → B → A.
  // Each new review starts with auto-install on for every eligible machine.
  if (draft && draft.key !== key) setDraft(undefined);
  const options: JonesBulkInstallOptions =
    draft?.key === key
      ? draft.options
      : {
          laptopId,
          selected: new Set(machines.map((machine) => machine.environmentId)),
          autoInstall: automatic,
          ...(migration ? { migrationReviewKey: migration.key } : {}),
        };
  const change = (patch: Partial<JonesBulkInstallOptions>) =>
    setDraft({ key, options: { ...options, ...patch } });
  const eligible = machines.filter(
    (machine) => machine.automatic && options.selected.has(machine.environmentId),
  );
  return {
    machines,
    cliMigrationSeconds: migration?.seconds,
    remainingRows,
    options,
    eligible,
    include: (id: EnvironmentId, checked: boolean) => {
      const selected = new Set(options.selected);
      const autoInstall = new Set(options.autoInstall);
      if (checked) {
        selected.add(id);
        // Including a machine again restores the review default.
        if (automatic.has(id)) autoInstall.add(id);
      } else {
        selected.delete(id);
        autoInstall.delete(id);
      }
      change({ selected, autoInstall });
    },
    automate: (checked: boolean, id?: EnvironmentId) => {
      const autoInstall = new Set(options.autoInstall);
      for (const { environmentId } of eligible) {
        if (id !== undefined && id !== environmentId) continue;
        if (checked) autoInstall.add(environmentId);
        else autoInstall.delete(environmentId);
      }
      change({ autoInstall });
    },
  };
}

export function JonesInstallChoices({
  review,
}: {
  readonly review: NonNullable<ReturnType<typeof useJonesBulkReview>>;
}) {
  const gt = useGT();
  const { options, machines, eligible } = review;
  const { autoInstall, selected, laptopId } = options;
  return (
    <div className="flex min-w-0 flex-col gap-2 border-t pt-2 text-sm">
      <label className="flex items-center gap-2 font-medium">
        <Checkbox
          checked={autoInstall.size === eligible.length}
          indeterminate={autoInstall.size > 0 && autoInstall.size < eligible.length}
          onCheckedChange={(checked) => review.automate(checked)}
        />
        {machines.every((machine) => machine.automatic) ? (
          <T>Auto-install on all selected machines</T>
        ) : (
          <T>Auto-install on all eligible machines</T>
        )}
      </label>
      {machines.map(({ environmentId, label, automatic }) => (
        <div
          key={environmentId}
          className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 max-[24rem]:grid-cols-1"
        >
          {environmentId === laptopId ? (
            <span>
              <T>
                Laptop <span className="text-muted-foreground text-xs">(required)</span>
              </T>
            </span>
          ) : (
            <label className="flex min-w-0 items-center gap-2">
              <Checkbox
                aria-label={gt`Include ${{ label }}`}
                checked={selected.has(environmentId)}
                onCheckedChange={(checked) => review.include(environmentId, checked)}
              />
              <span className="wrap-anywhere">{label}</span>
            </label>
          )}
          {automatic && selected.has(environmentId) ? (
            <label className="flex items-center gap-2 text-xs">
              <Checkbox
                aria-label={gt`Auto-install on ${{ label }}`}
                checked={autoInstall.has(environmentId)}
                onCheckedChange={(checked) => review.automate(checked, environmentId)}
              />
              <T>Auto-install</T>
            </label>
          ) : !automatic && selected.has(environmentId) ? (
            <span className="text-muted-foreground text-xs">
              <T>Manual install only</T>
            </span>
          ) : null}
        </div>
      ))}
      <p className="text-muted-foreground text-xs">
        <T>Other machines wait for Laptop verification. These choices apply only to this update.</T>
      </p>
      {review.cliMigrationSeconds === undefined ? null : (
        <p className="text-muted-foreground text-xs" data-bulk-migration-limit="">
          <T>
            Laptop migration limit: <Var>{review.cliMigrationSeconds}</Var> seconds, set from the
            CLI.
          </T>
        </p>
      )}
      {autoInstall.size > 0 && (
        <p role="status" className="text-warning text-xs">
          <T>
            Automatic installs restart the app or server when ready and may interrupt running
            threads.
          </T>
          {autoInstall.has(laptopId) ? <T> Laptop may make a full backup copy first.</T> : null}
        </p>
      )}
    </div>
  );
}
