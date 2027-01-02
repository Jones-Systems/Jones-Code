import type { UnattendedUpdatesStatus } from "@t3tools/contracts/jones/unattendedUpdates";

/** The night in a few lines, for the text form of `t3_install_status` and the offline CLI. */
export function formatUnattendedUpdates(status: UnattendedUpdatesStatus): ReadonlyArray<string> {
  const lines = [
    `Overnight installs: ${status.enabled ? "on" : "off"} · ${status.windowStart} to ${status.windowEnd} · ${status.timeZone ?? "no time zone chosen"}`,
  ];
  if (status.window !== undefined) {
    lines.push(`- Last window ${status.window.startsAt} to ${status.window.endsAt}`);
    for (const skip of status.window.skips)
      lines.push(`  - ${skip.code} · ${skip.firstAt} to ${skip.lastAt} · ${skip.reason}`);
  }
  for (const attempt of status.attempts)
    lines.push(
      `- Attempt ${attempt.sourceSha} · ${attempt.attemptedAt} · ${attempt.outcome}${attempt.reason === undefined ? "" : ` · ${attempt.reason}`}`,
    );
  return lines;
}
