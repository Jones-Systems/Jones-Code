import { useAtomValue } from "@effect/atom-react";
import {
  createHistoryMirrorAtoms,
  HISTORY_MIRROR_RETENTION_DAYS_RANGE,
  historyMirrorDisplayState,
  historyMirrorLease,
  parseHistoryMirrorRetentionDays,
  supportsHistoryMirror,
  type HistoryMirrorDisplayState,
} from "@t3tools/client-runtime/jones/historyMirror";
import { sortProjectsByGroupOrder } from "@t3tools/client-runtime/state/project-grouping";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessReadScope,
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type PeerLinkSummary,
  type ProjectId,
} from "@t3tools/contracts";
import type {
  HistoryMirrorGrant,
  HistoryMirrorRoute,
  HistoryMirrorSubscription,
} from "@t3tools/contracts/jones/historyMirror";
import { useGT, useMessages } from "gt-react";
import { type ReactNode, useId, useRef, useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Switch } from "~/components/ui/switch";
import { requestConfirmDialog } from "~/confirmDialog";
import { connectionAtomRuntime } from "~/connection/runtime";
import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useSidebarProjectGroups } from "~/hooks/useSidebarProjectGroups";
import { formatBytes } from "~/lib/formatBytes";
import { useProjects } from "~/state/entities";
import { useEnvironment } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatExpiresInLabel, formatRelativeTimeLabel } from "~/timestampFormat";
import { ExcludedProjectList } from "../settings/ExcludedProjectList";
import {
  SettingsDisclosure,
  SettingsErrorText,
  SettingsInlineDisclosure,
  SettingsItemRow,
  SettingsSelect,
} from "../settings/settingsKit";

const historyMirror = createHistoryMirrorAtoms(connectionAtomRuntime);

// The server moves a subscription between states on its own, so a visible list asks again.
const SUBSCRIPTIONS_REFRESH_MS = 30_000;
// A grant lists at most this many excluded projects.
const MAX_EXCLUDED_PROJECTS = 500;

type Gt = ReturnType<typeof useGT>;

/**
 * Settings → Connections controls for the read-only thread-history mirror, in three parts: what
 * this environment lets paired machines copy or read offline, which linked environments this
 * server mirrors, and which mirror serves a source's offline reads. Renders nothing on a server
 * that does not advertise the mirror.
 */
export function HistoryMirrorSettings({
  environmentId,
  links,
}: {
  readonly environmentId: EnvironmentId;
  /** The environments this one has linked to, as the list above already read them. */
  readonly links: readonly PeerLinkSummary[];
}) {
  const environment = useEnvironment(environmentId);
  if (!supportsHistoryMirror(environment?.serverConfig?.environment.capabilities)) return null;
  return (
    <>
      <InboundHistoryMirrorAccess environmentId={environmentId} />
      <HistoryMirrorSubscriptions environmentId={environmentId} links={links} />
      <OfflineMirrorRoutes environmentId={environmentId} links={links} />
    </>
  );
}

function failureText(result: AtomCommandResult<unknown, unknown>, fallback: string): string {
  if (result._tag === "Success") return fallback;
  const failure = squashAtomCommandFailure(result);
  return failure instanceof Error && failure.message.length > 0 ? failure.message : fallback;
}

/**
 * Runs one command at a time for a row and keeps its failure text. The action returns the
 * failure to show, or null on success.
 */
function useCommandStatus() {
  const gt = useGT();
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (action: () => Promise<string | null>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    const failure = await action().catch(() => gt`The request failed.`);
    inFlight.current = false;
    setBusy(false);
    setError(failure);
  };
  return { busy, error, run };
}

// Inbound: what this environment lets a paired machine copy or read.

type GrantPatch = Partial<
  Pick<
    HistoryMirrorGrant,
    "allowMirrorSync" | "allowOfflineMirrorRead" | "excludedProjectIds" | "offlineRetentionDays"
  >
>;

function InboundHistoryMirrorAccess({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const hasReadScope = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const canWrite = useAtomValue(historyMirror.setGrant.permissionAtom(environmentId));
  const grants = useEnvironmentQuery(
    hasReadScope ? historyMirror.grants({ environmentId, input: {} }) : null,
    useMessages(),
  );
  const sidebarProjectGroups = useSidebarProjectGroups();
  const projects = sortProjectsByGroupOrder(
    useProjects().filter(
      (project) => project.environmentId === environmentId && project.isScratch !== true,
    ),
    sidebarProjectGroups,
  );
  useLiveRefresh(
    () => {
      if (hasReadScope && !grants.isPending) grants.refresh();
    },
    { key: `history-mirror-grants:${environmentId}`, intervalMs: null, refreshOnShow: true },
  );
  if (!hasReadScope) return null;
  const allowed =
    grants.data?.grants.filter((grant) => grant.allowMirrorSync || grant.allowOfflineMirrorRead)
      .length ?? 0;

  return (
    <SettingsDisclosure
      title={gt`Inbound history mirror access`}
      summary={
        grants.error
          ? gt`Unavailable`
          : !grants.data
            ? gt`Loading…`
            : grants.data.grants.length === 0
              ? gt`No paired machines`
              : gt`${{ allowed }} of ${{ total: grants.data.grants.length }} allowed`
      }
      description={gt`Let a paired machine keep a read-only copy of this environment's thread history, or read that copy from a mirror while this environment is offline. Both are off until you allow them. Revoking access, or unlinking the machine, deletes its copy.`}
    >
      {grants.error ? (
        <MutedItem>{gt`Could not load history mirror access.`}</MutedItem>
      ) : grants.data === null ? null : grants.data.grants.length === 0 ? (
        <MutedItem>{gt`No paired machines are linked to this environment yet.`}</MutedItem>
      ) : (
        grants.data.grants.map((grant) => (
          <InboundGrantRow
            key={grant.sessionId}
            environmentId={environmentId}
            grant={grant}
            canWrite={canWrite && !grants.isPending}
            projects={projects}
            refresh={grants.refresh}
          />
        ))
      )}
    </SettingsDisclosure>
  );
}

/** A one-line muted note inside a disclosure, for an empty or failed list. */
function MutedItem({ children }: { readonly children: ReactNode }) {
  return (
    <SettingsItemRow inset title={<span className="text-muted-foreground">{children}</span>} />
  );
}

/** One setting on a peer's history mirror grant: its label and help beside the control. */
function GrantSetting({
  label,
  description,
  control,
}: {
  readonly label: string;
  readonly description?: string;
  readonly control: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-4 py-1.5">
      <div className="min-w-0 space-y-0.5">
        <p className="text-xs font-medium text-foreground">{label}</p>
        {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
      </div>
      <div className="flex shrink-0 items-center">{control}</div>
    </div>
  );
}

function InboundGrantRow({
  environmentId,
  grant,
  canWrite,
  projects,
  refresh,
}: {
  readonly environmentId: EnvironmentId;
  readonly grant: HistoryMirrorGrant;
  readonly canWrite: boolean;
  readonly projects: readonly { readonly id: ProjectId; readonly title: string }[];
  readonly refresh: () => void;
}) {
  const gt = useGT();
  const labelId = useId();
  const setGrant = useAtomCommand(historyMirror.setGrant, {
    label: "set history mirror access",
    reportFailure: false,
  });
  const { busy, error, run } = useCommandStatus();
  const disabled = !canWrite || busy;
  const save = (patch: GrantPatch) =>
    run(async () => {
      const result = await setGrant({
        environmentId,
        input: {
          sessionId: grant.sessionId,
          expectedRevision: grant.revision,
          allowMirrorSync: grant.allowMirrorSync,
          allowOfflineMirrorRead: grant.allowOfflineMirrorRead,
          excludedProjectIds: grant.excludedProjectIds,
          offlineRetentionDays: grant.offlineRetentionDays,
          ...patch,
        },
      });
      if (result._tag === "Success") return null;
      // The usual failure is a stale revision, so show the current grant again.
      refresh();
      return failureText(result, gt`Could not save history mirror access.`);
    });
  const syncLabel = gt`Allow mirror sync`;
  const readLabel = gt`Allow offline mirror read`;
  const retentionLabel = gt`Offline retention (days)`;
  return (
    <SettingsItemRow
      inset
      role="group"
      aria-labelledby={labelId}
      title={
        <span id={labelId} className="font-medium">
          {grant.label}
        </span>
      }
    >
      <div className="mt-1 divide-y divide-border/50">
        <GrantSetting
          label={syncLabel}
          description={gt`Keep a read-only copy of this environment's threads on that machine.`}
          control={
            <Switch
              size="sm"
              aria-label={gt`${{ setting: syncLabel }} for ${{ label: grant.label }}`}
              aria-describedby={labelId}
              checked={grant.allowMirrorSync}
              disabled={disabled}
              onCheckedChange={(allowMirrorSync) => void save({ allowMirrorSync })}
            />
          }
        />
        <GrantSetting
          label={readLabel}
          description={gt`Let that machine read mirrors of this environment's threads while it is offline.`}
          control={
            <Switch
              size="sm"
              aria-label={gt`${{ setting: readLabel }} for ${{ label: grant.label }}`}
              aria-describedby={labelId}
              checked={grant.allowOfflineMirrorRead}
              disabled={disabled}
              onCheckedChange={(allowOfflineMirrorRead) => void save({ allowOfflineMirrorRead })}
            />
          }
        />
        <GrantSetting
          label={retentionLabel}
          control={
            <RetentionDaysField
              // Typing is a draft; a saved or refreshed value replaces it.
              key={grant.offlineRetentionDays}
              days={grant.offlineRetentionDays}
              label={gt`${{ setting: retentionLabel }} for ${{ label: grant.label }}`}
              disabled={disabled}
              onCommit={(offlineRetentionDays) => void save({ offlineRetentionDays })}
            />
          }
        />
      </div>
      {projects.length > 0 ? (
        <SettingsInlineDisclosure
          label={
            grant.excludedProjectIds.length === 0
              ? gt`Excluded projects`
              : gt`Excluded projects (${{ count: grant.excludedProjectIds.length }})`
          }
        >
          <ExcludedProjectList
            projects={projects}
            excludedProjectIds={grant.excludedProjectIds}
            limit={MAX_EXCLUDED_PROJECTS}
            disabled={disabled}
            onChange={(excludedProjectIds) => void save({ excludedProjectIds })}
          />
        </SettingsInlineDisclosure>
      ) : null}
      <SettingsErrorText className="pt-1">{error}</SettingsErrorText>
    </SettingsItemRow>
  );
}

function RetentionDaysField({
  days,
  label,
  disabled,
  onCommit,
}: {
  readonly days: number;
  readonly label: string;
  readonly disabled: boolean;
  readonly onCommit: (days: number) => void;
}) {
  const [draft, setDraft] = useState(String(days));
  const parsed = parseHistoryMirrorRetentionDays(draft);
  // A saved value outside the range chosen here, set elsewhere, is shown as it is.
  const invalid = parsed === null && draft !== String(days);
  const commit = () => {
    if (parsed !== null && parsed !== days) onCommit(parsed);
  };
  return (
    <Input
      className="w-20"
      size="compact"
      type="number"
      inputMode="numeric"
      min={HISTORY_MIRROR_RETENTION_DAYS_RANGE.min}
      max={HISTORY_MIRROR_RETENTION_DAYS_RANGE.max}
      step={1}
      value={draft}
      aria-label={label}
      aria-invalid={invalid}
      disabled={disabled}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") commit();
      }}
    />
  );
}

// Mirror: the linked environments this server keeps a read-only copy of.

const STATE_BADGE_VARIANTS: Record<
  HistoryMirrorDisplayState,
  "success" | "warning" | "error" | "info" | "secondary"
> = {
  fresh: "success",
  stale: "warning",
  offline_source: "warning",
  partial: "warning",
  syncing: "info",
  idle: "secondary",
  unsupported: "secondary",
  revoked: "error",
  error: "error",
};

function stateLabel(state: HistoryMirrorDisplayState, gt: Gt): string {
  switch (state) {
    case "fresh":
      return gt`Fresh`;
    case "stale":
      return gt`Stale`;
    case "offline_source":
      return gt`Source offline`;
    case "partial":
      return gt`Partial`;
    case "idle":
      return gt`Idle`;
    case "syncing":
      return gt`Syncing`;
    case "revoked":
      return gt`Access revoked`;
    case "unsupported":
      return gt`Not supported`;
    case "error":
      return gt`Sync failed`;
  }
}

function stateHint(state: HistoryMirrorDisplayState, enabled: boolean, gt: Gt): string | null {
  switch (state) {
    case "stale":
      return gt`Not refreshed within two sync intervals, so the copy may be out of date.`;
    case "offline_source":
      return gt`The source cannot be reached. Reads use the last copy.`;
    case "partial":
      return gt`The last sync failed. Reads use the last good copy.`;
    case "revoked":
      return gt`The source ended this mirror's access, so its copy was deleted.`;
    case "unsupported":
      return gt`The source does not support history mirrors yet.`;
    case "error":
      return gt`The first sync failed.`;
    case "idle":
      return enabled ? gt`Waiting for the first sync.` : null;
    case "fresh":
    case "syncing":
      return null;
  }
}

// A purge reason such as "disabled" is not a failure, so only these states show the server's text.
const STATES_WITH_ERROR_DETAIL: ReadonlySet<HistoryMirrorDisplayState> = new Set([
  "offline_source",
  "partial",
  "unsupported",
  "error",
]);

function HistoryMirrorSubscriptions({
  environmentId,
  links,
}: {
  readonly environmentId: EnvironmentId;
  readonly links: readonly PeerLinkSummary[];
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = Date.parse(`${useNowMinute()}:00.000Z`);
  const hasReadScope = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canWrite = useAtomValue(historyMirror.setSubscription.permissionAtom(environmentId));
  const subscriptions = useEnvironmentQuery(
    hasReadScope ? historyMirror.subscriptions({ environmentId, input: {} }) : null,
    m,
  );
  useLiveRefresh(
    () => {
      if (hasReadScope && !subscriptions.isPending) subscriptions.refresh();
    },
    {
      key: `history-mirror-subscriptions:${environmentId}`,
      intervalMs: SUBSCRIPTIONS_REFRESH_MS,
      refreshOnShow: true,
    },
  );
  // Without a linked environment there is nothing to mirror, and the list above says so.
  if (!hasReadScope || links.length === 0) return null;
  const bySource = new Map(
    (subscriptions.data?.subscriptions ?? []).map((row) => [row.sourceEnvironmentId, row]),
  );

  const mirrored = links.filter(
    (link) => bySource.get(link.environmentId)?.enabled === true,
  ).length;

  return (
    <SettingsDisclosure
      title={gt`History mirrors on this server`}
      summary={
        subscriptions.error
          ? gt`Unavailable`
          : gt`${{ mirrored }} of ${{ total: links.length }} mirrored`
      }
      description={gt`Keep a read-only copy of a linked environment's thread history here, so its threads stay readable while it is offline. The environment must allow it under its own inbound history mirror access. Turning a mirror off deletes the copy.`}
    >
      {subscriptions.error ? <MutedItem>{gt`Could not load history mirrors.`}</MutedItem> : null}
      {links.map((link) => (
        <HistoryMirrorSubscriptionRow
          key={link.environmentId}
          environmentId={environmentId}
          link={link}
          subscription={bySource.get(link.environmentId) ?? null}
          canWrite={canWrite}
          nowMs={nowMs}
          refresh={subscriptions.refresh}
        />
      ))}
    </SettingsDisclosure>
  );
}

function HistoryMirrorSubscriptionRow({
  environmentId,
  link,
  subscription,
  canWrite,
  nowMs,
  refresh,
}: {
  readonly environmentId: EnvironmentId;
  readonly link: PeerLinkSummary;
  readonly subscription: HistoryMirrorSubscription | null;
  readonly canWrite: boolean;
  readonly nowMs: number;
  readonly refresh: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const setSubscription = useAtomCommand(historyMirror.setSubscription, {
    label: "set history mirror subscription",
    reportFailure: false,
  });
  const syncNow = useAtomCommand(historyMirror.syncNow, {
    label: "sync history mirror now",
    reportFailure: false,
  });
  const purgeMirror = useAtomCommand(historyMirror.purgeMirror, {
    label: "purge history mirror",
    reportFailure: false,
  });
  const { busy, error, run } = useCommandStatus();
  const [action, setAction] = useState<"sync" | "purge" | null>(null);
  const sourceEnvironmentId = link.environmentId;
  const enabled = subscription?.enabled === true;
  const state: HistoryMirrorDisplayState =
    subscription === null ? "idle" : historyMirrorDisplayState(subscription, nowMs);
  const lease = subscription === null ? null : historyMirrorLease(subscription, nowMs);
  const hint = stateHint(state, enabled, gt);
  const hasCopy =
    subscription !== null &&
    (subscription.threadCount > 0 ||
      subscription.storedBytes > 0 ||
      subscription.lastSyncedAt !== null);
  const disabled = !canWrite || busy;

  const toggle = (nextEnabled: boolean) =>
    run(async () => {
      const result = await setSubscription({
        environmentId,
        input: { sourceEnvironmentId, enabled: nextEnabled },
      });
      if (result._tag === "Success") return null;
      refresh();
      return failureText(result, gt`Could not change this history mirror.`);
    });
  const sync = () => {
    setAction("sync");
    return run(async () => {
      const result = await syncNow({ environmentId, input: { sourceEnvironmentId } });
      if (result._tag === "Success") return null;
      refresh();
      return failureText(result, gt`Could not sync this history mirror.`);
    });
  };
  const purge = async () => {
    const confirmed = await (requestConfirmDialog(
      gt`Delete this server's copy of ${{ label: link.label }}'s thread history? It is copied again on the next sync while the mirror stays on.`,
      { variant: "destructive" },
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    setAction("purge");
    await run(async () => {
      const result = await purgeMirror({ environmentId, input: { sourceEnvironmentId } });
      if (result._tag === "Success") return null;
      refresh();
      return failureText(result, gt`Could not delete this history mirror.`);
    });
  };

  const facts =
    subscription !== null && enabled
      ? [
          subscription.lastSyncedAt === null
            ? gt`Not synced yet`
            : gt`Last synced ${{ elapsed: formatRelativeTimeLabel(subscription.lastSyncedAt, nowMs, m) }}`,
          lease !== null && lease.kind !== "none"
            ? gt`Offline lease: ${{ expiry: formatExpiresInLabel(lease.expiresAt, nowMs, m) }}`
            : null,
          subscription.threadCount > 0
            ? gt`${{ count: subscription.threadCount }} threads copied (${{ size: formatBytes(subscription.storedBytes) }})`
            : null,
          subscription.evictedThreadCount > 0
            ? gt`${{ count: subscription.evictedThreadCount }} threads evicted to stay within the storage limit`
            : null,
          subscription.lastError !== null && STATES_WITH_ERROR_DETAIL.has(state)
            ? subscription.lastError
            : null,
        ].filter((fact): fact is string => fact !== null)
      : [];

  return (
    <SettingsItemRow
      inset
      role="group"
      aria-label={link.label}
      title={
        <>
          <span className="font-medium">{link.label}</span>
          <Badge variant={STATE_BADGE_VARIANTS[state]} size="sm">
            {stateLabel(state, gt)}
          </Badge>
        </>
      }
      description={hint}
      meta={
        facts.length > 0 ? (
          <ul className="flex flex-wrap gap-x-1.5 gap-y-0.5">
            {facts.map((fact, index) => (
              <li key={fact} className="flex items-center gap-x-1.5">
                {index > 0 ? (
                  <span aria-hidden="true" className="text-muted-foreground/60">
                    ·
                  </span>
                ) : null}
                <span>{fact}</span>
              </li>
            ))}
          </ul>
        ) : null
      }
      control={
        <>
          {subscription !== null && enabled ? (
            <Button
              size="xs"
              variant="outline"
              disabled={disabled || state === "syncing"}
              onClick={() => void sync()}
            >
              {busy && action === "sync" ? gt`Syncing…` : gt`Sync now`}
            </Button>
          ) : null}
          {subscription !== null && (enabled || hasCopy) ? (
            <Button
              size="xs"
              variant="ghost-destructive"
              disabled={disabled || !hasCopy}
              onClick={() => void purge()}
            >
              {busy && action === "purge" ? gt`Purging…` : gt`Purge mirror`}
            </Button>
          ) : null}
          <Switch
            size="sm"
            aria-label={gt`Mirror ${{ label: link.label }}`}
            checked={enabled}
            disabled={disabled}
            onCheckedChange={(next) => void toggle(next)}
          />
        </>
      }
    >
      <SettingsErrorText className="pt-1">{error}</SettingsErrorText>
    </SettingsItemRow>
  );
}

// Routes: which mirror a third machine asks when a source is offline.

function OfflineMirrorRoutes({
  environmentId,
  links,
}: {
  readonly environmentId: EnvironmentId;
  readonly links: readonly PeerLinkSummary[];
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = Date.parse(`${useNowMinute()}:00.000Z`);
  const hasReadScope = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canWrite = useAtomValue(historyMirror.setRoute.permissionAtom(environmentId));
  const routes = useEnvironmentQuery(
    hasReadScope ? historyMirror.routes({ environmentId, input: {} }) : null,
    m,
  );
  useLiveRefresh(
    () => {
      if (hasReadScope && !routes.isPending) routes.refresh();
    },
    { key: `history-mirror-routes:${environmentId}`, intervalMs: null, refreshOnShow: true },
  );
  const saved = routes.data?.routes ?? [];
  // A route names two other environments, so fewer than two links leave nothing to choose.
  if (!hasReadScope || (saved.length === 0 && links.length < 2)) return null;
  const labels = new Map(links.map((link) => [link.environmentId, link.label]));
  const labelOf = (id: EnvironmentId) => labels.get(id) ?? id;

  return (
    <SettingsDisclosure
      title={gt`Offline mirror routes`}
      summary={
        routes.error
          ? gt`Unavailable`
          : saved.length === 0
            ? gt`No routes`
            : saved.length === 1
              ? gt`1 route`
              : gt`${{ count: saved.length }} routes`
      }
      description={gt`When a linked environment is offline, read its thread history from the mirror you choose here. The environment must allow this machine to read mirrors offline, and the mirror must hold a copy.`}
    >
      {routes.error ? <MutedItem>{gt`Could not load mirror routes.`}</MutedItem> : null}
      {saved.map((route) => (
        <MirrorRouteRow
          key={route.sourceEnvironmentId}
          environmentId={environmentId}
          route={route}
          sourceLabel={labelOf(route.sourceEnvironmentId)}
          mirrorLabel={labelOf(route.mirrorEnvironmentId)}
          canWrite={canWrite}
          nowMs={nowMs}
          refresh={routes.refresh}
        />
      ))}
      <AddMirrorRoute
        environmentId={environmentId}
        links={links}
        routedSources={new Set(saved.map((route) => route.sourceEnvironmentId))}
        canWrite={canWrite}
        refresh={routes.refresh}
      />
    </SettingsDisclosure>
  );
}

function MirrorRouteRow({
  environmentId,
  route,
  sourceLabel,
  mirrorLabel,
  canWrite,
  nowMs,
  refresh,
}: {
  readonly environmentId: EnvironmentId;
  readonly route: HistoryMirrorRoute;
  readonly sourceLabel: string;
  readonly mirrorLabel: string;
  readonly canWrite: boolean;
  readonly nowMs: number;
  readonly refresh: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const setRoute = useAtomCommand(historyMirror.setRoute, {
    label: "set history mirror route",
    reportFailure: false,
  });
  const { busy, error, run } = useCommandStatus();
  const disabled = !canWrite || busy;
  const save = (mirrorEnvironmentId: EnvironmentId | null, enabled: boolean) =>
    run(async () => {
      const result = await setRoute({
        environmentId,
        input: { sourceEnvironmentId: route.sourceEnvironmentId, mirrorEnvironmentId, enabled },
      });
      if (result._tag === "Success") return null;
      refresh();
      return failureText(result, gt`Could not save this mirror route.`);
    });
  const title = gt`${{ source: sourceLabel }} → ${{ mirror: mirrorLabel }}`;
  return (
    <SettingsItemRow
      inset
      role="group"
      aria-label={title}
      title={<span className="font-medium">{title}</span>}
      description={
        route.ticketExpiresAt === null
          ? gt`No reader ticket yet. This machine fetches one while the source is reachable.`
          : gt`Reader ticket: ${{ expiry: formatExpiresInLabel(route.ticketExpiresAt, nowMs, m) }}`
      }
      control={
        <>
          <Button
            size="xs"
            variant="ghost-destructive"
            disabled={disabled}
            aria-label={gt`Remove the route for ${{ source: sourceLabel }}`}
            onClick={() => void save(null, route.enabled)}
          >
            {gt`Remove`}
          </Button>
          <Switch
            size="sm"
            aria-label={gt`Use ${{ mirror: mirrorLabel }} when ${{ source: sourceLabel }} is offline`}
            checked={route.enabled}
            disabled={disabled}
            onCheckedChange={(enabled) => void save(route.mirrorEnvironmentId, enabled)}
          />
        </>
      }
    >
      <SettingsErrorText className="pt-1">{error}</SettingsErrorText>
    </SettingsItemRow>
  );
}

function AddMirrorRoute({
  environmentId,
  links,
  routedSources,
  canWrite,
  refresh,
}: {
  readonly environmentId: EnvironmentId;
  readonly links: readonly PeerLinkSummary[];
  readonly routedSources: ReadonlySet<EnvironmentId>;
  readonly canWrite: boolean;
  readonly refresh: () => void;
}) {
  const gt = useGT();
  const setRoute = useAtomCommand(historyMirror.setRoute, {
    label: "add history mirror route",
    reportFailure: false,
  });
  const { busy, error, run } = useCommandStatus();
  const [sourceId, setSourceId] = useState("");
  const [mirrorId, setMirrorId] = useState("");
  const sources = links.filter((link) => !routedSources.has(link.environmentId));
  // A mirror cannot be its own source, so choosing the source clears a matching mirror.
  const mirrors = links.filter((link) => link.environmentId !== sourceId);
  const source = sources.find((link) => link.environmentId === sourceId);
  const mirror = mirrors.find((link) => link.environmentId === mirrorId);
  if (sources.length === 0 || links.length < 2) return null;
  const disabled = !canWrite || busy;
  const add = () => {
    if (source === undefined || mirror === undefined) return Promise.resolve();
    return run(async () => {
      const result = await setRoute({
        environmentId,
        input: {
          sourceEnvironmentId: source.environmentId,
          mirrorEnvironmentId: mirror.environmentId,
          enabled: true,
        },
      });
      if (result._tag !== "Success") {
        refresh();
        return failureText(result, gt`Could not add this mirror route.`);
      }
      setSourceId("");
      setMirrorId("");
      return null;
    });
  };
  const sourceLabel = gt`Source environment`;
  const mirrorLabel = gt`Mirror environment`;
  return (
    <SettingsItemRow
      inset
      title={<span className="font-medium">{gt`Add a route`}</span>}
      description={gt`Choose a source and the mirror to read while it is offline.`}
      control={
        <>
          <SettingsSelect
            label={sourceLabel}
            value={source?.environmentId ?? null}
            placeholder={gt`Choose a source…`}
            disabled={disabled}
            className="sm:w-40"
            options={sources.map((link) => [link.environmentId, link.label] as const)}
            onChange={setSourceId}
          />
          {/* Only between selects that share a line; stacked selects read top to bottom. */}
          <span
            aria-hidden="true"
            className="hidden text-xs text-muted-foreground @min-[28rem]/settings-item:inline"
          >
            →
          </span>
          <SettingsSelect
            label={mirrorLabel}
            value={mirror?.environmentId ?? null}
            placeholder={gt`Choose a mirror…`}
            disabled={disabled}
            className="sm:w-40"
            options={mirrors.map((link) => [link.environmentId, link.label] as const)}
            onChange={setMirrorId}
          />
          <Button
            size="xs"
            variant="outline"
            disabled={disabled || source === undefined || mirror === undefined}
            onClick={() => void add()}
          >
            {gt`Add route`}
          </Button>
        </>
      }
    >
      <SettingsErrorText className="pt-1">{error}</SettingsErrorText>
    </SettingsItemRow>
  );
}
