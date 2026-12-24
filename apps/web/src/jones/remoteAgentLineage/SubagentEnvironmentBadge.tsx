import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2RemoteTaskChild } from "@t3tools/contracts/orchestrationV2";

import { EnvironmentMachineIcon } from "../../components/EnvironmentMachineIcon";
import { useEnvironment } from "../../state/environments";
import { resolveMachineIdentity } from "./model";
import { resolveEnvironmentEmoji } from "./subagentSummary";

/**
 * Bare colorful environment badge tucked into the bottom-right corner of a
 * subagent avatar circle. Shows for every environment, including Laptop (🏡).
 */
export function SubagentEnvironmentBadge({
  environmentId,
  remote,
}: {
  readonly environmentId: EnvironmentId;
  readonly remote?: OrchestrationV2RemoteTaskChild | undefined;
}) {
  const targetEnvironmentId = remote?.environmentId ?? environmentId;
  const environment = useEnvironment(targetEnvironmentId);
  const label = environment?.label ?? remote?.label ?? null;
  const kind = environment?.serverConfig?.environment.platform.machine ?? null;
  const emoji = resolveEnvironmentEmoji(label, kind);

  if (emoji !== null) {
    return (
      <span
        aria-hidden="true"
        data-subagent-env-badge={targetEnvironmentId}
        className="pointer-events-none absolute -right-0.5 -bottom-0.5 z-10 text-4xs leading-none drop-shadow-xs"
      >
        {emoji}
      </span>
    );
  }

  const machine = resolveMachineIdentity(label, kind);
  return (
    <span
      aria-hidden="true"
      data-subagent-env-badge={targetEnvironmentId}
      className="pointer-events-none absolute -right-0.5 -bottom-0.5 z-10 inline-flex items-center justify-center text-foreground/90 drop-shadow-xs"
    >
      <EnvironmentMachineIcon kind={machine.kind} className="size-2.5" />
    </span>
  );
}
