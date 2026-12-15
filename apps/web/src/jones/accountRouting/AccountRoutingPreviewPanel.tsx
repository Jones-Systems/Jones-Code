import { useGT } from "gt-react";

import { SettingsRow } from "../../components/settings/settingsLayout";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { RoutingPreview } from "./settingsApi";
import type { RoutingAccount } from "./settingsModel";
import { SettingsBleedList, SettingsSelect } from "../settings/settingsKit";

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
        return gt`Next launch`;
      case "selectedUnverified":
        return gt`Next launch · allowance unverified`;
      case "available":
        return gt`Available`;
      case "excluded":
        return gt`Excluded`;
      case "outsidePhase":
        return gt`Held outside this phase`;
      case "ruleComplete":
        return gt`Held after rule completion`;
      case "noAllowance":
        return gt`Held by allowance`;
      case "unverified":
        return gt`Allowance or model unverified`;
      case "alias":
        return gt`Same logical account`;
    }
  };
  const winner = preview?.selectedInstanceId;
  const accountLabel = (id: string) => accounts.find((account) => account.id === id)?.label ?? id;
  const message =
    preview?.reason === "ruleComplete"
      ? gt`New automatic launches are on hold.`
      : preview?.reason === "phaseStalled"
        ? gt`This phase is waiting for an account.`
        : gt`No account is available for this launch.`;

  const unavailable = preview?.candidates
    ? accounts.filter(
        (account) =>
          account.state === "enabled" &&
          !preview.candidates?.some((candidate) => candidate.instanceId === account.id),
      )
    : [];

  return (
    <SettingsRow
      title={gt`Preview next launch`}
      description={
        preview
          ? undefined
          : gt`See which account the next automatic launch would use for a project and model.`
      }
      status={
        error ? (
          <span role="alert" className="text-destructive">
            {error}
          </span>
        ) : null
      }
      control={
        <div className="flex w-full flex-wrap items-center gap-2 @min-[32rem]/settings-row:w-auto @min-[32rem]/settings-row:justify-end">
          <SettingsSelect
            label={gt`Project`}
            value={projectId === "" ? null : projectId}
            placeholder={gt`No eligible projects`}
            disabled={busy || projects.length === 0}
            className="sm:w-40"
            options={projects.map((project) => [project.id as string, project.title] as const)}
            onChange={selectProject}
          />
          <SettingsSelect
            label={gt`Model`}
            value={model === "" ? null : model}
            placeholder={gt`No enabled models`}
            disabled={busy || models.length === 0}
            className="sm:w-40"
            options={models.map((entry) => [entry.id, entry.label] as const)}
            onChange={selectModel}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={!projectId || !model || pending || busy}
            onClick={run}
          >
            {pending ? gt`Checking…` : preview ? gt`Refresh preview` : gt`Run preview`}
          </Button>
        </div>
      }
    >
      {preview ? (
        <div aria-live="polite">
          <div className="space-y-0.5 pt-2 pb-1">
            <p className="text-sm text-foreground">
              {winner ? gt`Next account · ${{ account: accountLabel(winner) }}` : message}
            </p>
            {preview.nextReset !== null ? (
              <p className="text-xs text-muted-foreground">
                {gt`Next known reset · ${{ time: routingLocalTime(preview.nextReset) }}`}
              </p>
            ) : null}
          </div>
          {preview.candidates ? (
            <SettingsBleedList role="list">
              {preview.candidates.map((candidate) => (
                <div
                  key={candidate.instanceId}
                  role="listitem"
                  className="flex items-center justify-between gap-3 px-3 py-2 text-xs sm:px-4"
                >
                  <span className="min-w-0 truncate text-foreground">
                    {accountLabel(candidate.instanceId)}
                  </span>
                  <Badge
                    size="sm"
                    variant={candidate.reason === "selected" ? "success" : "secondary"}
                  >
                    {reason(candidate.reason)}
                  </Badge>
                </div>
              ))}
              {unavailable.map((account) => (
                <div
                  key={account.id}
                  role="listitem"
                  className="flex items-center justify-between gap-3 px-3 py-2 text-xs sm:px-4"
                >
                  <span className="min-w-0 truncate text-foreground">{account.label}</span>
                  <Badge size="sm" variant="secondary">
                    {gt`Unavailable for this launch`}
                  </Badge>
                </div>
              ))}
            </SettingsBleedList>
          ) : null}
        </div>
      ) : null}
    </SettingsRow>
  );
}
