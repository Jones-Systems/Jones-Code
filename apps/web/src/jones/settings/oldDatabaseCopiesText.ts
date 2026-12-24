import type { InstallCopiesStatus } from "@t3tools/contracts/jones/installCopies";
import type { useGT } from "gt-react";

import { formatFixed } from "~/lib/formatBytes";

type Translate = ReturnType<typeof useGT>;

export interface OldDatabaseCopiesText {
  /** Cleanup could not decide what is safe to remove, so nothing goes until that changes. */
  readonly stuck: boolean;
  readonly lines: ReadonlyArray<string>;
  /** The check's own words, for whoever helps with a stuck cleanup. */
  readonly detail?: string;
}

const shortIds = (reason: string) => reason.replace(/[a-f0-9]{16,}/g, (id) => id.slice(0, 12));

function stuckCause(status: InstallCopiesStatus, retire: boolean, gt: Translate): string {
  const reason = status.reason ?? "";
  if (status.resumable === true)
    return retire
      ? gt`An earlier cleanup was interrupted. Jones Code tries to finish it each time it starts.`
      : gt`An earlier cleanup was interrupted. Choose Retire above to let Jones Code finish it at its next start.`;
  if (/lacks its recovery pair|^missing |stale-attempt-selection/i.test(reason))
    return gt`An install record names a saved copy that is no longer on this computer.`;
  if (/unsettled|unfinished|incomplete|interrupted/i.test(reason))
    return gt`An earlier update or install did not finish cleanly.`;
  return gt`Jones Code found an install record it does not recognize.`;
}

/** Plain words for the Maintenance page: what can go, what stays, and why cleanup is stuck. */
export function describeOldDatabaseCopies(
  status: InstallCopiesStatus,
  retire: boolean,
  gt: Translate,
): OldDatabaseCopiesText {
  // Decimal, like Finder and macOS storage settings.
  const size = (bytes: number) =>
    bytes < 100_000_000
      ? gt`less than 0.1 GB`
      : gt`${{ amount: formatFixed(bytes / 1_000_000_000, 1) }} GB`;
  const lines: string[] = [];
  const detail =
    status.reason === undefined ? {} : { detail: shortIds(status.reason).slice(0, 200) };
  if (status.removed > 0) {
    const removed = size(status.removedBytes);
    lines.push(
      status.removed === 1
        ? gt`The last cleanup removed 1 old copy (${{ size: removed }}).`
        : gt`The last cleanup removed ${{ count: status.removed }} old copies (${{ size: removed }}).`,
    );
  }
  const waiting =
    status.reason === "busy" || status.reason?.startsWith("An update is being") === true;
  if (status.status === "held" && !waiting) {
    lines.push(
      gt`Cleanup is stuck, so nothing is being removed. ${{ cause: stuckCause(status, retire, gt) }}`,
    );
    if (status.heldBytes !== undefined)
      lines.push(gt`About ${{ size: size(status.heldBytes) }} of old copies is waiting.`);
    lines.push(gt`You can keep using and updating Jones Code.`);
    return { stuck: true, lines, ...detail };
  }
  const found = status.copies;
  if (found === undefined) {
    lines.push(
      waiting
        ? gt`An update or install was running during the last check. Jones Code checks again at its next start.`
        : gt`Jones Code could not check for old copies. It tries again at its next start.`,
    );
    return { stuck: false, lines, ...(waiting ? {} : detail) };
  }
  const offered = size(found.offeredBytes);
  if (found.offered === 0) lines.push(gt`There are no old copies to remove.`);
  else {
    lines.push(
      found.offered === 1
        ? gt`1 old copy (${{ size: offered }}) can be removed.`
        : gt`${{ count: found.offered }} old copies (${{ size: offered }}) can be removed.`,
      retire
        ? gt`Removal starts about a minute after Jones Code next starts.`
        : gt`Nothing is removed unless you choose Retire above.`,
    );
  }
  if (found.keptBytes > 0)
    lines.push(
      gt`One copy stays (${{ size: size(found.keptBytes) }}): the one that undoes the version you are running.`,
    );
  if (found.uncovered > 0) {
    const uncovered = size(found.uncoveredBytes);
    lines.push(
      found.uncovered === 1
        ? gt`Not part of this cleanup: 1 copy (${{ size: uncovered }}) set aside by an update that was undone.`
        : gt`Not part of this cleanup: ${{ count: found.uncovered }} copies (${{ size: uncovered }}) set aside by updates that were undone.`,
    );
  }
  return { stuck: false, lines };
}
