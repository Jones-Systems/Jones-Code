import { Toast } from "@base-ui/react/toast";
import { useAtomValue } from "@effect/atom-react";
import {
  createRepoFreshnessAtoms,
  repoFreshnessIncidents,
  repoFreshnessTarget,
  supportsRepoFreshnessHealth,
  type RepoFreshnessIncident,
} from "@t3tools/client-runtime/jones/repo-freshness";
import { latestLiveSubscriptionValue } from "@t3tools/client-runtime/jones/live-subscription";
import { AuthOrchestrationReadScope, AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import { RepoFreshnessBlocker } from "@t3tools/contracts/jones/repoFreshness";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, GitBranchIcon } from "lucide-react";
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";

import { Button } from "../../components/ui/button";
import { Spinner } from "../../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

const repoFreshness = createRepoFreshnessAtoms(connectionAtomRuntime);
const healthByEnvironment = environmentAtomList("web-repo-freshness-health", (environmentId) =>
  repoFreshness.health({ environmentId, input: {} }),
);
const dismissalsSchema = Schema.Array(
  Schema.Struct({
    key: Schema.String,
    branchName: Schema.String,
    behindCount: Schema.Number,
    blocker: Schema.NullOr(RepoFreshnessBlocker),
    dismissedAtMs: Schema.optionalKey(Schema.Number),
  }),
);

const MINUTE_MS = 60_000;
const noopSubscribe = () => () => {};
const subscribeMinuteClock = (onChange: () => void) => {
  const timer = setInterval(onChange, MINUTE_MS);
  return () => clearInterval(timer);
};
const getMinuteSnapshot = () => Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS;

function formatBehindDuration(behindSinceMs: number, nowMs: number): string {
  const elapsedHours = Math.max(1, Math.floor((nowMs - behindSinceMs) / (60 * 60 * 1_000)));
  if (elapsedHours >= 24) {
    return `${Math.floor(elapsedHours / 24)}d`;
  }
  return `${elapsedHours}h`;
}

const blockerText = {
  empty_index_or_no_checkout: msg("The checkout or its Git index is missing or empty."),
  dirty_worktree: msg("The checkout has uncommitted changes."),
  non_default_branch: msg("The project checkout is on another branch."),
  detached_head: msg("The project checkout has a detached HEAD."),
  diverged_or_ahead: msg("The local branch has commits outside the remote default branch."),
  fetch_or_auth_failed: msg("The remote check failed. The count is from the last verified check."),
  checkout_policy: msg("The checkout’s Git configuration requires a manual update."),
  checkout_unverified: msg("The checkout could not be verified for a safe update."),
} satisfies Record<RepoFreshnessBlocker, string>;

function HealthRow({
  row,
  nowMs,
}: {
  readonly row: RepoFreshnessIncident;
  readonly nowMs: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const check = useAtomCommand(repoFreshness.checkHealth);
  const openProject = useNewThreadHandler();
  const canWrite = useEnvironmentScope(row.environmentId, AuthSourceControlWriteScope);
  const { branchName, aheadCount, behindCount, behindSinceMs, blocker } = row.localDefault;
  const run = (action: "check" | "fast-forward") => {
    const target = repoFreshnessTarget(row);
    void check({ ...target, input: { ...target.input, action } });
  };
  return (
    <li aria-label={row.projectTitle} className="border-t border-border/60 py-2">
      <div className="wrap-break-word font-medium">{row.projectTitle}</div>
      <div className="wrap-break-word text-muted-foreground">
        {typeof behindSinceMs === "number"
          ? gt`${{ environment: row.environmentLabel }} · ${{ branch: branchName }} · ${{ duration: formatBehindDuration(behindSinceMs, nowMs) }} behind · ${{ count: behindCount }} ${plural({ behindCount }, { one: "commit", other: "commits" })}`
          : gt`${{ environment: row.environmentLabel }} · ${{ branch: branchName }} · ${{ count: behindCount }} ${plural({ behindCount }, { one: "commit behind", other: "commits behind" })}`}
      </div>
      {blocker !== null ? (
        <div className="text-muted-foreground">{m(blockerText[blocker])}</div>
      ) : null}
      {blocker === null && !row.localDefault.autoPull ? (
        <div className="text-muted-foreground">
          <T>Automatic pull is off.</T>
        </div>
      ) : null}
      <div className="mt-1.5 flex flex-wrap gap-1">
        {canWrite ? (
          <Button size="xs" variant="outline" disabled={row.checking} onClick={() => run("check")}>
            <T>Check now</T>
          </Button>
        ) : null}
        {canWrite && aheadCount === 0 && blocker === null ? (
          <Button size="xs" disabled={row.checking} onClick={() => run("fast-forward")}>
            <T>Fast-forward</T>
          </Button>
        ) : null}
        <Button
          size="xs"
          variant="ghost"
          onClick={() =>
            void openProject({ environmentId: row.environmentId, projectId: row.projectId })
          }
        >
          <T>Open project</T>
        </Button>
      </div>
    </li>
  );
}

function HealthToastBody({
  rows,
  nowMs,
}: {
  readonly rows: ReadonlyArray<RepoFreshnessIncident>;
  readonly nowMs: number;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(true);
  const detailsId = useId();
  const checking = rows.filter((row) => row.checking).length;
  return (
    <div className="w-full min-w-0 pr-5">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={detailsId}
        className="flex w-full items-start gap-2 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={() => setExpanded((previous) => !previous)}
      >
        <GitBranchIcon aria-hidden className="h-lh w-4 shrink-0 text-warning" />
        <Toast.Title render={<span />} className="min-w-0 flex-1 wrap-break-word font-medium" />
        {expanded ? (
          <ChevronDownIcon aria-hidden className="h-lh w-3.5 shrink-0" />
        ) : (
          <ChevronRightIcon aria-hidden className="h-lh w-3.5 shrink-0" />
        )}
      </button>
      {checking > 0 ? (
        <p role="status" className="flex items-center gap-1.5 py-1 text-xs text-muted-foreground">
          <Spinner size="sm" aria-hidden="true" />
          {gt`${plural(
            { count: checking },
            {
              one: part`Checking ${{ count: checking }} project…`,
              other: part`Checking ${{ count: checking }} projects…`,
            },
          )}`}
        </p>
      ) : null}
      <div id={detailsId} hidden={!expanded}>
        <ul className="mt-2 max-h-[45vh] overflow-y-auto text-xs">
          {rows.map((row) => (
            <HealthRow key={row.key} row={row} nowMs={nowMs} />
          ))}
        </ul>
      </div>
    </div>
  );
}

export function RepoFreshnessNotice() {
  const gt = useGT();
  const { environments } = useEnvironments();
  const readers = useEnvironmentsWithScope(environments, AuthOrchestrationReadScope);
  const targets = environments.filter(
    ({ environmentId, serverConfig }) =>
      readers.has(environmentId) && supportsRepoFreshnessHealth(serverConfig?.environment),
  );
  const health = useAtomValue(
    healthByEnvironment(environmentIdsKey(targets.map((e) => e.environmentId))),
  );
  const [dismissed, setDismissed] = useLocalStorage(
    "t3code:repo-freshness-dismissals:v1",
    [],
    dismissalsSchema,
  );
  const [clockActive, setClockActive] = useState(false);
  const [deadlineNowMs, setDeadlineNowMs] = useState(0);
  const minuteNowMs = useSyncExternalStore(
    clockActive ? subscribeMinuteClock : noopSubscribe,
    getMinuteSnapshot,
    getMinuteSnapshot,
  );
  const nowMs = Math.max(minuteNowMs, deadlineNowMs);
  const { visible, resolvedKeys, nextDeadlineMs } = repoFreshnessIncidents(
    targets.flatMap((environment, index) => {
      const result = health[index];
      const rows =
        result === undefined ? [] : Option.getOrElse(latestLiveSubscriptionValue(result), () => []);
      return rows.map((row) => ({
        ...row,
        environmentId: environment.environmentId,
        environmentLabel: environment.displayLabel,
      }));
    }),
    dismissed,
    nowMs,
  );
  const shouldTick = visible.length > 0;
  if (clockActive !== shouldTick) setClockActive(shouldTick);
  const active = useRef<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Wake at the earliest 12h staleness or dismissal-expiry deadline when idle.
  useEffect(() => {
    if (visible.length > 0 || nextDeadlineMs === null) return;
    let timer: number | undefined;
    const check = () => {
      window.clearTimeout(timer);
      const current = Date.now();
      if (current >= nextDeadlineMs) {
        setDeadlineNowMs(current);
        return;
      }
      timer = window.setTimeout(
        check,
        Math.max(1, Math.min(Math.ceil(nextDeadlineMs - current), 2_147_483_647)),
      );
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") check();
    };
    check();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [visible.length, nextDeadlineMs]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Release the imperative toast when the app notice unmounts.
  useEffect(
    () => () => {
      if (active.current !== null) toastManager.close(active.current);
      active.current = null;
    },
    [],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reconcile persisted dismissals and the toast with verified server snapshots.
  useEffect(() => {
    if (dismissed.some(({ key }) => resolvedKeys.has(key)))
      setDismissed((previous) => previous.filter(({ key }) => !resolvedKeys.has(key)));
    const existing = active.current;
    const first = visible[0];
    if (first === undefined) {
      active.current = null;
      if (existing !== null) toastManager.close(existing);
      return;
    }
    const branch = first.localDefault.branchName;
    const count = visible.length;
    const title = visible.every((row) => row.localDefault.branchName === branch)
      ? gt`${plural(
          { count },
          {
            one: part`${{ count }} project behind or blocked on ${{ branch }}`,
            other: part`${{ count }} projects behind or blocked on ${{ branch }}`,
          },
        )}`
      : gt`${{ count }} projects behind or blocked on their default branches`;
    const options = stackedThreadToast({
      title,
      type: "warning",
      timeout: 0,
      data: {
        bodyContent: <HealthToastBody rows={visible} nowMs={nowMs} />,
        explicitDismissOnly: true,
        hideCopyButton: true,
        onClose: () => {
          const keys = new Set(visible.map(({ key }) => key));
          const dismissedAtMs = Date.now();
          setDismissed((previous) => [
            ...previous.filter(({ key }) => !keys.has(key)),
            ...visible.map(({ key, localDefault: { branchName, behindCount, blocker } }) => ({
              key,
              branchName,
              behindCount,
              blocker,
              dismissedAtMs,
            })),
          ]);
          active.current = null;
        },
      },
    });
    if (existing === null) active.current = toastManager.add(options);
    else toastManager.update(existing, options);
  }, [visible, dismissed, setDismissed, resolvedKeys, gt, nowMs]);
  return null;
}
