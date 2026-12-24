import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { settingsFileIssuesOf } from "@t3tools/client-runtime/jones/settings-file-issues";
import { T, Var } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { serverEnvironment } from "~/state/server";

/**
 * Says that an environment's settings.json cannot be used, and goes away when that environment
 * reports it usable again. The issue belongs to the environment that sent it: the same screen can
 * show several environments, and one's broken file says nothing about another's.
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
  if (issues.length === 0) return null;
  return (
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
  );
}
