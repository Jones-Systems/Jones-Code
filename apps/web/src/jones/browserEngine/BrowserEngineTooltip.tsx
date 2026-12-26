import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { useEnvironmentLabel } from "~/state/environments";

/** Two engines can hold a profile of the same name, so a tab says which one it uses and where. */
export function BrowserEngineTooltip(props: {
  readonly title: string;
  readonly engineLabel: string;
  readonly environmentId: EnvironmentId | null;
}) {
  const computer = useEnvironmentLabel(props.environmentId);
  return (
    <div className="flex flex-col gap-0.5">
      <span dir="auto">{props.title}</span>
      <span className="text-muted-foreground">
        {computer === null ? props.engineLabel : `${props.engineLabel} · ${computer}`}
      </span>
    </div>
  );
}
