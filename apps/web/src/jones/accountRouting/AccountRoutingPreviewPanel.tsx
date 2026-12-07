import { useGT } from "gt-react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { RoutingPreview } from "./settingsApi";
import type { RoutingAccount } from "./settingsModel";
import { routingSelectClass } from "./AccountRoutingPolicyEditor";

export function routingLocalTime(value: number | string) {
  return new Date(value).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

export function AccountRoutingPreviewPanel({
  projects,
  projectId,
  selectProject,
  models,
  model,
  selectModel,
  run,
  preview,
  accounts,
  pending,
  error,
  busy,
}: {
  readonly projects: readonly EnvironmentProject[];
  readonly projectId: string;
  readonly selectProject: (id: string) => void;
  readonly models: readonly { id: string; label: string }[];
  readonly model: string;
  readonly selectModel: (id: string) => void;
  readonly run: () => void;
  readonly preview: RoutingPreview | undefined;
  readonly accounts: readonly RoutingAccount[];
  readonly pending: boolean;
  readonly error: string | undefined;
  readonly busy: boolean;
}) {
  const gt = useGT();
  const reason = (value: NonNullable<RoutingPreview["candidates"]>[number]["reason"]) => {
    switch (value) {
      case "selected":
        return gt("Next launch");
      case "selectedUnverified":
        return gt("Next launch · allowance unverified");
      case "available":
        return gt("Available");
      case "excluded":
        return gt("Excluded");
      case "outsidePhase":
        return gt("Held outside this phase");
      case "ruleComplete":
        return gt("Held after rule completion");
      case "noAllowance":
        return gt("Held by allowance");
      case "unverified":
        return gt("Allowance or model unverified");
      case "alias":
        return gt("Same logical account");
    }
  };
  const winner = preview?.selectedInstanceId;
  const accountLabel = (id: string) => accounts.find((account) => account.id === id)?.label ?? id;
  const message =
    preview?.reason === "ruleComplete"
      ? gt("New automatic launches are on hold.")
      : preview?.reason === "phaseStalled"
        ? gt("This phase is waiting for an account.")
        : gt("No account is available for this launch.");

  return (
    <div className="grid gap-2 rounded-md border border-border bg-muted/25 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-medium">{gt("Preview next launch")}</h4>
        <Button
          size="xs"
          variant="outline"
          disabled={!projectId || !model || pending || busy}
          onClick={run}
        >
          {pending ? gt("Checking…") : preview ? gt("Refresh preview") : gt("Run preview")}
        </Button>
      </div>
      <div className="flex min-w-0 flex-wrap gap-2">
        <label className="grid min-w-0 gap-1 text-xs text-muted-foreground">
          {gt("Project")}
          <select
            className={routingSelectClass}
            aria-label={gt("Project")}
            value={projectId}
            onChange={(event) => selectProject(event.target.value)}
            disabled={busy}
          >
            {projects.length === 0 ? <option value="">{gt("No eligible projects")}</option> : null}
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.title}
              </option>
            ))}
          </select>
        </label>
        <label className="grid min-w-0 gap-1 text-xs text-muted-foreground">
          {gt("Model")}
          <select
            className={routingSelectClass}
            aria-label={gt("Model")}
            value={model}
            onChange={(event) => selectModel(event.target.value)}
            disabled={busy}
          >
            {models.length === 0 ? <option value="">{gt("No enabled models")}</option> : null}
            {models.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      {preview ? (
        <div aria-live="polite" className="grid gap-1.5 border-t border-border pt-2">
          <p className="text-sm">
            {winner ? gt("Next account · {account}", { account: accountLabel(winner) }) : message}
          </p>
          {preview.nextReset !== null ? (
            <p className="text-xs text-muted-foreground">
              {gt("Next known reset · {time}", { time: routingLocalTime(preview.nextReset) })}
            </p>
          ) : null}
          {preview.candidates ? (
            <ul className="grid gap-1 text-xs">
              {preview.candidates.map((candidate) => (
                <li
                  key={candidate.instanceId}
                  className="flex flex-wrap items-center justify-between gap-1.5"
                >
                  <span>{accountLabel(candidate.instanceId)}</span>
                  <Badge variant={candidate.reason === "selected" ? "success" : "secondary"}>
                    {reason(candidate.reason)}
                  </Badge>
                </li>
              ))}
              {accounts
                .filter(
                  (account) =>
                    account.state === "enabled" &&
                    !preview.candidates?.some((candidate) => candidate.instanceId === account.id),
                )
                .map((account) => (
                  <li
                    key={account.id}
                    className="flex flex-wrap items-center justify-between gap-1.5"
                  >
                    <span>{account.label}</span>
                    <Badge variant="secondary">{gt("Unavailable for this launch")}</Badge>
                  </li>
                ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
