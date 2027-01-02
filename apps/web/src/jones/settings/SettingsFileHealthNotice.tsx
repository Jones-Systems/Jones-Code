import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  pullRequestWatchIssueOf,
  settingsFileIssuesOf,
} from "@t3tools/client-runtime/jones/settings-file-issues";
import { T, useMessages, Var } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import { memo } from "react";

import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "~/components/ui/popover";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem } from "~/components/ui/sidebar";
import { SIDEBAR_BUTTONS } from "~/jones/navigation/navigationEntries";
import { environmentPresentations } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";

/**
 * Says that an environment's settings.json cannot be used, and goes away when that environment
 * reports it usable again. The issue belongs to the environment that sent it: the same screen can
 * show several environments, and one's broken file says nothing about another's. An environment
 * that stopped watching pull requests gets a warning of its own, in the server's words.
 */
export function SettingsFileHealthNotice({
  environmentId,
  environmentLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}) {
  const configIssues = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.issues,
  );
  const issues = settingsFileIssuesOf(configIssues);
  const watchIssue = pullRequestWatchIssueOf(configIssues);
  return (
    <>
      {issues.length > 0 ? (
        <Alert variant="warning" data-testid="settings-file-health-notice">
          <TriangleAlertIcon />
          <AlertTitle>
            <T>
              The settings file on <Var>{environmentLabel}</Var> cannot be used
            </T>
          </AlertTitle>
          <AlertDescription>
            {issues.map((issue) => (
              <p key={`${issue.kind}:${issue.message}`}>{issue.message}</p>
            ))}
            <p>
              <T>Settings changes are not saved until the file is fixed.</T>
            </p>
          </AlertDescription>
        </Alert>
      ) : null}
      {watchIssue !== undefined ? (
        <Alert variant="warning" data-testid="pull-request-watch-health-notice">
          <TriangleAlertIcon />
          <AlertTitle>{environmentLabel}</AlertTitle>
          <AlertDescription>
            <p>{watchIssue.message}</p>
          </AlertDescription>
        </Alert>
      ) : null}
    </>
  );
}

/**
 * One footer icon while any connected environment reports that its pull request watcher stopped
 * recovering, so the outage stays visible from any screen without waiting for someone to open
 * Provider Settings. Disconnected environments' cached snapshots are ignored.
 */
export const SidebarPullRequestWatchWarning = memo(function SidebarPullRequestWatchWarning() {
  const m = useMessages();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const affected = [...presentations].flatMap(([environmentId, presentation]) => {
    // A disconnected computer's last config snapshot is stale, not a current warning.
    if (presentation.connection.phase !== "connected") return [];
    const watchIssue = pullRequestWatchIssueOf(presentation.serverConfig?.issues);
    if (watchIssue === undefined) return [];
    return [
      {
        environmentId,
        label: presentation.serverConfig?.environment.label ?? presentation.entry.target.label,
        message: watchIssue.message,
      },
    ];
  });
  if (affected.length === 0) return null;
  const hosts = affected.map(({ label }) => label).join(", ");
  const title = `${m(SIDEBAR_BUTTONS.pullRequests.label)} · ${hosts}`;
  return (
    <SidebarMenuItem className="shrink-0">
      <Popover>
        <SharedTooltipTrigger
          render={
            <PopoverTrigger
              render={
                <SidebarMenuButton
                  size="icon"
                  type="button"
                  aria-label={title}
                  data-testid="sidebar-pull-request-watch-warning"
                />
              }
            />
          }
          label={title}
        >
          <span className="inline-flex text-warning-foreground">
            <TriangleAlertIcon className="size-4" />
          </span>
        </SharedTooltipTrigger>
        <PopoverPopup side="top" align="end" padding="compact" width="md">
          <PopoverTitle>
            <span className="wrap-anywhere">{title}</span>
          </PopoverTitle>
          <ul className="mt-1 space-y-1.5 text-xs">
            {affected.map(({ environmentId, label, message }) => (
              <li key={environmentId} className="wrap-anywhere">
                <div className="font-medium text-foreground">{label}</div>
                <p className="text-muted-foreground">{message}</p>
              </li>
            ))}
          </ul>
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
});
