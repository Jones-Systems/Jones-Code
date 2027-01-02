import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ErrorDeskIncident } from "@t3tools/contracts/jones/errorDesk";
import { Link } from "@tanstack/react-router";
import { part, plural, useGT, useMessages } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import { SettingsScopeNotice } from "~/components/settings/SettingsScopeNotice";
import { useSettingsScope } from "~/components/settings/SettingsScopeContext";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "~/components/settings/settingsLayout";
import { Alert, AlertAction, AlertDescription } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { Spinner } from "~/components/ui/spinner";
import { Switch } from "~/components/ui/switch";
import { toastManager } from "~/components/ui/toast";
import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { errorDesk, fixerAction, openErrorReport, refreshErrorDesk } from "./errorDeskState";
import { describeIncident, stateLabel } from "./errorText";

const REFRESH_MS = 30_000;

/**
 * Settings → Jones Code → Error Desk: what failed on one computer, and the button to fix it. The
 * settings shell itself says when that computer is not connected.
 */
export function ErrorDeskSettings() {
  const { environment } = useSettingsScope();
  if (environment === null || environment === undefined)
    return <SettingsScopeNotice target="environment" />;
  return (
    <SettingsPageContainer>
      <ErrorDeskList key={environment.environmentId} environmentId={environment.environmentId} />
    </SettingsPageContainer>
  );
}

function ErrorDeskList({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const [includeDismissed, setIncludeDismissed] = useState(false);
  const canChange = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const list = useEnvironmentQuery(
    errorDesk.list({ environmentId, input: { includeDismissed } }),
    useMessages(),
  );
  useLiveRefresh(
    () => {
      if (list.isPending) return false;
      list.refresh();
      return true;
    },
    { key: `error-desk:${environmentId}`, intervalMs: REFRESH_MS, refreshOnShow: true },
  );
  const incidents = list.data?.incidents;
  const outdated =
    list.failure !== null &&
    typeof list.failure === "object" &&
    "code" in list.failure &&
    list.failure.code === "outdated";
  return (
    <SettingsSection
      id="error-desk"
      title={gt`Error Desk`}
      description={gt`Errors that happened on this computer. Start fixer opens one new thread that tries one fix. It merges a standard fix and asks you about anything else. Nothing starts by itself.`}
      headerAction={
        <Button
          size="sm"
          variant="outline"
          disabled={!canChange || outdated}
          onClick={() => openErrorReport({ environmentId, threadRef: null, text: "" })}
        >
          {gt`Report an error`}
        </Button>
      }
    >
      {outdated ? (
        <Notice>{gt`This computer runs an older version. Update it to use the Error Desk.`}</Notice>
      ) : list.error !== null ? (
        <div className="p-3 sm:px-4">
          <Alert variant="error" role="alert">
            <AlertDescription>{list.error}</AlertDescription>
            <AlertAction>
              <Button size="sm" variant="outline" onClick={list.refresh}>{gt`Try again`}</Button>
            </AlertAction>
          </Alert>
        </div>
      ) : null}
      {incidents === undefined ? (
        list.error === null ? (
          <p
            role="status"
            className="flex items-center gap-2 px-3 py-4 text-sm text-muted-foreground sm:px-4"
          >
            <Spinner className="size-4" />
            {gt`Loading errors…`}
          </p>
        ) : null
      ) : incidents.length === 0 ? (
        <Notice>{gt`No errors recorded.`}</Notice>
      ) : (
        incidents.map((incident) => (
          <IncidentRow
            key={incident.incidentId}
            environmentId={environmentId}
            incident={incident}
            disabled={!canChange}
          />
        ))
      )}
      {incidents === undefined ? null : (
        <SettingsRow
          title={gt`Show closed errors`}
          control={
            <Switch
              aria-label={gt`Show closed errors`}
              checked={includeDismissed}
              onCheckedChange={(checked) => setIncludeDismissed(Boolean(checked))}
            />
          }
        />
      )}
    </SettingsSection>
  );
}

function Notice({ children }: { readonly children: string }) {
  return (
    <p role="status" className="px-3 py-4 text-sm text-muted-foreground sm:px-4">
      {children}
    </p>
  );
}

function IncidentRow({
  environmentId,
  incident,
  disabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly incident: ErrorDeskIncident;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<"start" | "dismiss" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const change = useAtomCommand(errorDesk.change, { reportFailure: false });
  const { title, advice } = describeIncident(incident, m);
  const action = fixerAction(incident);
  const run = async (name: "start" | "dismiss") => {
    if (busy !== null) return;
    setBusy(name);
    setProblem(null);
    const result = await change({
      environmentId,
      input: { action: name, incidentId: incident.incidentId },
    });
    setBusy(null);
    refreshErrorDesk(environmentId);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const failure = squashAtomCommandFailure(result);
      setProblem(failure instanceof Error ? failure.message : gt`The request failed.`);
      return;
    }
    if (name === "start")
      toastManager.add({
        type: "success",
        title: gt`Fixer started`,
        ...(result.value.notice === undefined ? {} : { description: result.value.notice }),
      });
  };
  const times = gt`${plural(
    { count: incident.occurrenceCount },
    {
      one: part`Happened once`,
      other: part`Happened ${{ count: incident.occurrenceCount }} times`,
    },
  )}`;
  return (
    <SettingsRow
      data-error-desk-incident={incident.incidentId}
      title={<span className="wrap-anywhere">{title}</span>}
      description={
        <>
          <span>{times}</span>
          {" · "}
          <time dateTime={incident.lastSeenAt}>
            {gt`last seen ${{ time: formatRelativeTimeLabel(incident.lastSeenAt, m, nowMs) }}`}
          </time>
        </>
      }
      status={
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <Badge variant={incident.state === "pr_open" ? "info" : "outline"}>
            {stateLabel(incident.state, m)}
          </Badge>
          {incident.prUrl === null ? null : (
            <a
              className="underline underline-offset-2"
              href={incident.prUrl}
              target="_blank"
              rel="noreferrer"
            >
              {gt`Pull request`}
            </a>
          )}
          {incident.fixer != null && incident.fixer.state === "ended" ? (
            <span>{gt`An earlier fixer ended`}</span>
          ) : null}
        </span>
      }
      control={
        <>
          {action === "open" ? (
            <Button
              size="sm"
              variant="outline"
              render={
                <Link
                  to="/$environmentId/$threadId"
                  params={buildThreadRouteParams(
                    scopeThreadRef(environmentId, ThreadId.make(incident.fixer!.threadId)),
                  )}
                />
              }
            >
              {gt`Open fixer`}
            </Button>
          ) : action === "start" || action === "finish" ? (
            <Button
              size="sm"
              variant="outline"
              disabled={disabled || busy !== null}
              onClick={() => void run("start")}
            >
              {busy === "start" ? <Spinner className="size-3.5" /> : null}
              {busy === "start"
                ? gt`Starting…`
                : action === "finish"
                  ? gt`Finish starting`
                  : gt`Start fixer`}
            </Button>
          ) : null}
          {incident.state === "dismissed" ? null : (
            <Button
              size="sm"
              variant="ghost"
              disabled={disabled || busy !== null}
              onClick={() => void run("dismiss")}
            >
              {gt`Dismiss`}
            </Button>
          )}
        </>
      }
    >
      {advice === null ? null : (
        <p className="pt-2 text-sm">
          <span className="font-medium">{gt`What to do:`}</span> {advice}
        </p>
      )}
      {problem === null ? null : (
        <p role="alert" className="pt-2 text-sm text-destructive-foreground wrap-anywhere">
          {problem}
        </p>
      )}
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger
          className="group/details -ms-1 mt-1 flex min-h-8 items-center gap-1 rounded-md px-1 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          aria-label={gt`Details for ${{ error: title }}`}
        >
          <ChevronRightIcon className="size-3.5 transition-transform group-data-panel-open/details:rotate-90 motion-reduce:transition-none" />
          {gt`Details`}
        </CollapsibleTrigger>
        <CollapsiblePanel>
          {open ? <IncidentDetails environmentId={environmentId} incident={incident} /> : null}
        </CollapsiblePanel>
      </Collapsible>
    </SettingsRow>
  );
}

function IncidentDetails({
  environmentId,
  incident,
}: {
  readonly environmentId: EnvironmentId;
  readonly incident: ErrorDeskIncident;
}) {
  const gt = useGT();
  const shown = useEnvironmentQuery(
    errorDesk.show({ environmentId, input: { incidentId: incident.incidentId } }),
    useMessages(),
  );
  const facts = [
    [gt`Error ID`, incident.incidentId],
    [gt`Code`, incident.code],
    [gt`Where`, `${incident.source} / ${incident.stage}`],
    ...(incident.driverOrPlatform === "none"
      ? []
      : [[gt`Provider`, incident.driverOrPlatform] as const]),
  ] as const;
  return (
    <div className="space-y-3 pt-1 pb-3 text-xs">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
        {facts.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="font-mono wrap-anywhere">{value}</dd>
          </div>
        ))}
      </dl>
      {shown.error === null ? null : (
        <p className="text-muted-foreground">{gt`The latest examples could not be loaded.`}</p>
      )}
      {shown.data?.occurrences === undefined ? null : (
        <ul className="space-y-1.5" aria-label={gt`Latest examples`}>
          {shown.data.occurrences.slice(0, 5).map((occurrence, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- Occurrences have no ID, and several can share a time.
            <li key={`${occurrence.occurredAt}:${index}`} className="wrap-anywhere">
              <time dateTime={occurrence.occurredAt}>
                {new Date(occurrence.occurredAt).toLocaleString()}
              </time>
              {" · "}
              {gt`version ${{ version: occurrence.installedVersion }}`}
              {occurrence.threadId === null ? null : (
                <>
                  {" · "}
                  <Link
                    className="underline underline-offset-2"
                    to="/$environmentId/$threadId"
                    params={buildThreadRouteParams(
                      scopeThreadRef(environmentId, ThreadId.make(occurrence.threadId)),
                    )}
                  >
                    {gt`Open thread`}
                  </Link>
                </>
              )}
              {occurrence.summary === null ? null : (
                <span className="block text-muted-foreground">{occurrence.summary}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
