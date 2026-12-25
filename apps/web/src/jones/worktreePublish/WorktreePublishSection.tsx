import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  WORKTREE_PUBLISH_OUTCOME_UNKNOWN,
  WORKTREE_PUBLISH_VERSION,
  type WorktreePublishDecision,
  type WorktreePublishOwnerItem,
  type WorktreePublishOwnerListResult,
  type WorktreeTakeoverFence,
} from "@t3tools/contracts/jones/worktreePublish";
import { T, useGT, Var } from "gt-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Input } from "~/components/ui/input";
import { useEnvironment } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { worktreePublishApi } from "./api";

export function WorktreePublishSection({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const gt = useGT();
  const environment = useEnvironment(environmentId);
  const supported =
    environment?.serverConfig?.environment.capabilities.worktreePublishVersion ===
    WORKTREE_PUBLISH_VERSION;
  const hasWriteScope = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const enabled = supported && hasWriteScope;

  const [data, setData] = useState<WorktreePublishOwnerListResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const refresh = async () => {
    if (!enabled) return;
    setLoading(true);
    setError(null);
    try {
      const next = await worktreePublishApi.listRequests(environmentId);
      setData(next);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : gt`Could not load worktree publish requests.`,
      );
    }
    setLoading(false);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Long-poll subscription keeps incoming worktree publish requests live while the Requests page is mounted.
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();

    const run = async () => {
      let revision: number | undefined;
      while (!controller.signal.aborted) {
        try {
          const next = await worktreePublishApi.listRequests(environmentId, {
            ...(revision === undefined ? {} : { afterRevision: revision, waitMs: 20_000 }),
            signal: controller.signal,
          });
          if (controller.signal.aborted) return;
          setData(next);
          setError(null);
          revision = next.revision;
        } catch (cause) {
          if (controller.signal.aborted) return;
          setError(
            cause instanceof Error ? cause.message : gt`Could not load worktree publish requests.`,
          );
          await new Promise((resolve) => setTimeout(resolve, 4_000));
        }
      }
    };
    void run();
    return () => {
      controller.abort();
    };
  }, [enabled, environmentId, gt]);

  if (!enabled) return null;

  const items = data?.items ?? [];
  const activeFences = data?.activeFences ?? [];
  const pendingCount = data?.pendingCount ?? 0;

  if (items.length === 0 && activeFences.length === 0 && error === null) {
    return null;
  }

  return (
    <section
      className="space-y-3 rounded-lg border border-border bg-card/40 p-4"
      aria-label={gt`Worktree publish requests on ${{ label }}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-semibold">
            <T>Worktree publish requests</T>
          </h3>
          <span className="text-xs text-muted-foreground">
            <T>
              on <Var>{label}</Var>
            </T>
          </span>
          {pendingCount > 0 ? (
            <Badge variant="warning">
              <T>
                <Var>{pendingCount}</Var> awaiting approval
              </T>
            </Badge>
          ) : null}
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={loading}
          onClick={() => {
            void refresh();
          }}
        >
          <T>Refresh</T>
        </Button>
      </div>

      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      {activeFences.length > 0 ? (
        <div className="space-y-2">
          <p className="text-xs font-medium text-muted-foreground">
            <T>Active branch handovers</T>
          </p>
          {activeFences.map((fence) => (
            <ActiveTakeoverRow
              key={fence.fenceId}
              environmentId={environmentId}
              fence={fence}
              onChanged={refresh}
            />
          ))}
        </div>
      ) : null}

      <div className="space-y-3">
        {items.map((item) => (
          <WorktreePublishRequestCard
            key={item.requestId}
            environmentId={environmentId}
            initialItem={item}
            onUpdated={refresh}
          />
        ))}
      </div>
    </section>
  );
}

function ActiveTakeoverRow({
  environmentId,
  fence,
  onChanged,
}: {
  readonly environmentId: EnvironmentId;
  readonly fence: WorktreeTakeoverFence;
  readonly onChanged: () => Promise<void>;
}) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const reclaim = async (fastForward: boolean) => {
    setBusy(true);
    setMessage(null);
    try {
      const res = await worktreePublishApi.reclaimTakeover(environmentId, fence.fenceId, {
        expectedGeneration: fence.generation,
        fastForward,
      });
      if (res.warning) setMessage(res.warning);
      await onChanged();
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : gt`Could not reclaim branch ownership.`);
    }
    setBusy(false);
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background/60 px-3 py-2 text-xs">
      <div className="min-w-0 space-y-0.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-mono font-medium">{fence.branch}</span>
          <span className="text-muted-foreground">({fence.projectTitle})</span>
          <Badge variant={fence.state === "release_requested" ? "info" : "warning"}>
            {fence.state === "release_requested" ? (
              <T>Ready to reclaim</T>
            ) : (
              <T>
                Held by <Var>{fence.holderLabel}</Var>
              </T>
            )}
          </Badge>
        </div>
        <p className="text-muted-foreground">
          <T>
            Handoff SHA:{" "}
            <Var>
              <span className="font-mono">{fence.handoffSha?.slice(0, 8) ?? gt`pending`}</span>
            </Var>
          </T>
          {fence.releaseSha ? (
            <>
              {" · "}
              <T>
                Release SHA:{" "}
                <Var>
                  <span className="font-mono">{fence.releaseSha.slice(0, 8)}</span>
                </Var>
              </T>
            </>
          ) : null}
        </p>
        {message ? <p className="text-destructive">{message}</p> : null}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {fence.state === "release_requested" && fence.releaseSha ? (
          <Button
            size="sm"
            variant="default"
            disabled={busy}
            onClick={() => {
              void reclaim(true);
            }}
          >
            <T>Reclaim &amp; fast-forward</T>
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => {
            void reclaim(false);
          }}
        >
          <T>Reclaim ownership</T>
        </Button>
      </div>
    </div>
  );
}

/** Shows the start of a list and opens all of it, so nothing that is sent stays out of view. */
function ReviewList<Entry>({
  entries,
  preview,
  children,
}: {
  readonly entries: readonly Entry[];
  readonly preview: number;
  readonly children: (entry: Entry) => ReactNode;
}) {
  const gt = useGT();
  const [showAll, setShowAll] = useState(false);
  return (
    <>
      <ul className="mt-1 max-h-80 space-y-0.5 overflow-y-auto font-mono">
        {(showAll ? entries : entries.slice(0, preview)).map(children)}
      </ul>
      {entries.length > preview ? (
        <Button
          size="xs"
          variant="ghost"
          aria-expanded={showAll}
          onClick={() => setShowAll(!showAll)}
        >
          {showAll ? gt`Show less` : gt`Show all`}
        </Button>
      ) : null}
    </>
  );
}

/** Whether files are missing from a list. Servers that give no total stop at 500 without saying so. */
const isCut = (files: readonly unknown[], total: number | undefined) =>
  total === undefined ? files.length >= 500 : files.length < total;

function WorktreePublishRequestCard({
  environmentId,
  initialItem,
  onUpdated,
}: {
  readonly environmentId: EnvironmentId;
  readonly initialItem: WorktreePublishOwnerItem;
  readonly onUpdated: () => Promise<void>;
}) {
  const gt = useGT();
  const [overrideItem, setOverrideItem] = useState<WorktreePublishOwnerItem | null>(null);
  const item =
    overrideItem !== null && overrideItem.revision >= initialItem.revision
      ? overrideItem
      : initialItem;
  const [inspecting, setInspecting] = useState(false);
  const [deciding, setDeciding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [staleNotice, setStaleNotice] = useState(false);
  const [selectedUntracked, setSelectedUntracked] = useState<ReadonlySet<string>>(() => new Set());
  const [denyReason, setDenyReason] = useState("");
  const inspectedIdRef = useRef<string | null>(null);

  const loadPreflight = async (refresh: boolean) => {
    setInspecting(true);
    setError(null);
    setStaleNotice(false);
    try {
      const detailed = await worktreePublishApi.getRequest(environmentId, item.requestId, {
        refresh,
      });
      setOverrideItem(detailed);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : gt`Could not inspect worktree.`);
    }
    setInspecting(false);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Trigger one lazy owner-authorized Git preflight when a pending card is viewed.
  useEffect(() => {
    if (
      item.status !== "pending" ||
      item.preflight !== null ||
      inspectedIdRef.current === item.requestId
    ) {
      return;
    }
    inspectedIdRef.current = item.requestId;
    const controller = new AbortController();
    worktreePublishApi
      .getRequest(environmentId, item.requestId, { refresh: false, signal: controller.signal })
      .then((detailed) => {
        if (!controller.signal.aborted) {
          setOverrideItem(detailed);
        }
      })
      .catch((cause) => {
        if (!controller.signal.aborted) {
          setError(cause instanceof Error ? cause.message : gt`Could not inspect worktree.`);
        }
      });
    return () => {
      controller.abort();
    };
  }, [environmentId, gt, item.preflight, item.requestId, item.status]);

  const submitDecision = async (decision: WorktreePublishDecision) => {
    setDeciding(true);
    setError(null);
    setStaleNotice(false);
    try {
      const res = await worktreePublishApi.decide(environmentId, item.requestId, {
        decision,
        ...(item.preflight?.bindingDigest === undefined
          ? {}
          : { expectedBindingDigest: item.preflight.bindingDigest }),
        ...(decision === "deny" ? {} : { fullListAvailable: true }),
        ...(decision === "push_wip_snapshot" && selectedUntracked.size > 0
          ? { approvedUntrackedPaths: [...selectedUntracked] }
          : {}),
        ...(decision === "deny" && denyReason.trim().length > 0
          ? { denyReason: denyReason.trim() }
          : {}),
      });
      setOverrideItem(res.item);
      if (res.stale) {
        setStaleNotice(true);
      } else {
        await onUpdated();
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : gt`Could not complete publish decision.`);
    }
    setDeciding(false);
  };

  const preflight = item.preflight;
  const commitSecrets = preflight?.secretWarnings.filter((w) => w.source === "commit") ?? [];
  const hasBlockers = (preflight?.blockers.length ?? 0) > 0 || commitSecrets.length > 0;
  const commitsCut =
    preflight !== null && preflight.unpushedSubjects.length < preflight.unpushedCount;
  const filesCut =
    preflight !== null &&
    (isCut(preflight.stagedFiles, preflight.stagedCount) ||
      isCut(preflight.unstagedFiles, preflight.unstagedCount));
  const canPushBranch =
    item.status === "pending" &&
    preflight !== null &&
    !hasBlockers &&
    !commitsCut &&
    preflight.branch !== null &&
    preflight.isFastForward;
  const canPushWip =
    item.status === "pending" &&
    preflight !== null &&
    !hasBlockers &&
    !commitsCut &&
    !filesCut &&
    preflight.branch !== null &&
    (preflight.hasDirtyTracked || selectedUntracked.size > 0);
  const canHandOver =
    item.status === "pending" &&
    item.intent === "takeover" &&
    preflight !== null &&
    !hasBlockers &&
    !commitsCut &&
    preflight.branch !== null &&
    preflight.isFastForward &&
    !preflight.hasDirtyTracked &&
    preflight.activeConsumers.length === 0 &&
    preflight.existingFence === null;

  const outcomeUnknown = item.failureCode === WORKTREE_PUBLISH_OUTCOME_UNKNOWN;
  const statusVariant =
    item.status === "published"
      ? "success"
      : item.status === "pending" || item.status === "executing" || outcomeUnknown
        ? "warning"
        : item.status === "denied" || item.status === "failed"
          ? "error"
          : "secondary";

  return (
    <article className="space-y-3 rounded-md border border-border bg-background p-3.5 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{item.requesterLabel}</span>
            <Badge variant={item.intent === "takeover" ? "warning" : "info"}>
              {item.intent === "takeover" ? <T>Takeover</T> : <T>Snapshot</T>}
            </Badge>
            <Badge variant={statusVariant}>{outcomeUnknown ? gt`unknown` : item.status}</Badge>
            {preflight?.branch ? (
              <span className="font-mono text-xs text-muted-foreground">{preflight.branch}</span>
            ) : null}
          </div>
          <p className="text-xs text-muted-foreground">
            <T>
              Reason (peer-supplied, unverified): <Var>{item.reason || gt`None provided`}</Var>
            </T>
          </p>
          {item.requesterThreadId ? (
            <p className="text-xs text-muted-foreground">
              <T>
                Requesting thread (reported):{" "}
                <Var>
                  <span className="font-mono">{item.requesterThreadId}</span>
                </Var>
              </T>
            </p>
          ) : null}
        </div>
        {item.status === "pending" ? (
          <Button
            size="sm"
            variant="outline"
            disabled={inspecting || deciding}
            onClick={() => {
              void loadPreflight(true);
            }}
          >
            {inspecting ? <T>Inspecting…</T> : <T>Refresh preflight</T>}
          </Button>
        ) : null}
      </div>

      {staleNotice ? (
        <p
          role="alert"
          className="rounded border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-xs"
        >
          <T>
            Worktree state changed since preflight. Review the updated manifest below before
            approving.
          </T>
        </p>
      ) : null}

      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      {item.status === "pending" && inspecting && preflight === null ? (
        <p role="status" className="text-xs text-muted-foreground">
          <T>Running deterministic Git preflight…</T>
        </p>
      ) : null}

      {preflight ? (
        <div className="space-y-2.5 rounded border border-border/70 bg-muted/20 p-3 text-xs">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span>
              <T>
                Project:{" "}
                <Var>
                  <strong>{preflight.projectTitle}</strong>
                </Var>
              </T>
            </span>
            <span>
              <T>
                Branch:{" "}
                <Var>
                  <strong className="font-mono">{preflight.branch ?? gt`detached`}</strong>
                </Var>
              </T>
            </span>
            <span>
              <T>
                HEAD:{" "}
                <Var>
                  <span className="font-mono">{preflight.headSha?.slice(0, 8) ?? gt`none`}</span>
                </Var>
              </T>
            </span>
            <span>
              <T>
                Remote:{" "}
                <Var>
                  <span className="font-mono">
                    {preflight.remoteDisplay ?? preflight.remoteName ?? gt`unconfigured`}
                  </span>
                </Var>
              </T>
            </span>
            <span>
              <T>
                Unpushed commits:{" "}
                <Var>
                  <strong>{preflight.unpushedCount}</strong>
                </Var>
              </T>
            </span>
            <span>
              <T>
                Ignored files:{" "}
                <Var>
                  <strong>{preflight.ignoredCount}</strong>
                </Var>{" "}
                (never pushed)
              </T>
            </span>
          </div>

          {item.status === "pending" ? (
            <p className="text-muted-foreground">
              <T>
                The remote's default branch is checked again just before a push. If it changes in
                the moment after that check, the push still goes through.
              </T>
            </p>
          ) : null}

          {(preflight.remoteVisibility === "public" || preflight.remoteVisibility === "unknown") &&
          (preflight.hasDirtyTracked || selectedUntracked.size > 0) ? (
            <p className="rounded border border-destructive/40 bg-destructive/10 px-2 py-1 text-destructive">
              <T>
                Remote visibility is <Var>{preflight.remoteVisibility}</Var>. Pushing a WIP snapshot
                publishes unpushed commits plus selected changes to this remote audience and cannot
                be recalled.
              </T>
            </p>
          ) : null}

          {preflight.blockers.length > 0 ? (
            <div className="space-y-1 text-destructive">
              <p className="font-medium">
                <T>Blockers:</T>
              </p>
              <ul className="list-disc pl-4">
                {preflight.blockers.map((blocker) => (
                  <li key={blocker}>{blocker}</li>
                ))}
              </ul>
            </div>
          ) : null}

          {preflight.secretWarnings.length > 0 ? (
            <div className="space-y-1 text-destructive">
              <p className="font-medium">
                <T>Sensitive content detected:</T>
              </p>
              <ul className="list-disc pl-4">
                {preflight.secretWarnings.map((w) => (
                  <li key={`${w.source}:${w.commitSha ?? ""}:${w.path}:${w.rule}`}>
                    [{w.source}] <span className="font-mono">{w.path}</span>: {w.rule}
                    {w.commitSha ? ` (${w.commitSha.slice(0, 8)})` : ""}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {preflight.activeConsumers.length > 0 ? (
            <div className="space-y-1 text-warning-foreground">
              <p className="font-medium">
                <T>
                  Active work on this checkout (<Var>{preflight.activeConsumers.length}</Var>).
                  Takeover is blocked until idle:
                </T>
              </p>
              <ul className="list-disc pl-4">
                {preflight.activeConsumers.map((c) => (
                  <li key={`${c.kind}:${c.label}`}>{c.label}</li>
                ))}
              </ul>
            </div>
          ) : null}

          {item.status === "pending" && (commitsCut || filesCut) ? (
            <p className="text-destructive">
              {commitsCut ? (
                <T>Some commits are missing from this list, so nothing can be published here.</T>
              ) : (
                <T>
                  Some changed files are missing from this list, so a WIP snapshot can't be pushed
                  here.
                </T>
              )}
            </p>
          ) : null}

          {preflight.unpushedSubjects.length > 0 ? (
            <div>
              <p className="font-medium text-muted-foreground">
                <T>Unpushed commits:</T>
              </p>
              <ReviewList entries={preflight.unpushedSubjects} preview={8}>
                {(subject) => <li key={subject}>{subject}</li>}
              </ReviewList>
            </div>
          ) : null}

          {preflight.stagedFiles.length > 0 || preflight.unstagedFiles.length > 0 ? (
            <div className="grid gap-2 sm:grid-cols-2">
              {preflight.stagedFiles.length > 0 ? (
                <div>
                  <p className="font-medium text-muted-foreground">
                    <T>
                      Staged tracked files (
                      <Var>{preflight.stagedCount ?? preflight.stagedFiles.length}</Var>):
                    </T>
                  </p>
                  <ReviewList entries={preflight.stagedFiles} preview={12}>
                    {(f) => (
                      <li key={f.path}>
                        [{f.status}] {f.path}
                      </li>
                    )}
                  </ReviewList>
                </div>
              ) : null}
              {preflight.unstagedFiles.length > 0 ? (
                <div>
                  <p className="font-medium text-muted-foreground">
                    <T>
                      Unstaged tracked files (
                      <Var>{preflight.unstagedCount ?? preflight.unstagedFiles.length}</Var>):
                    </T>
                  </p>
                  <ReviewList entries={preflight.unstagedFiles} preview={12}>
                    {(f) => (
                      <li key={f.path}>
                        [{f.status}] {f.path}
                      </li>
                    )}
                  </ReviewList>
                </div>
              ) : null}
            </div>
          ) : null}

          {preflight.untrackedCandidates.length > 0 ? (
            <div className="space-y-1">
              <p className="font-medium text-muted-foreground">
                <T>Safe untracked files (excluded by default; opt in for WIP snapshot):</T>
              </p>
              <ReviewList entries={preflight.untrackedCandidates} preview={25}>
                {(entry) => {
                  const checked = selectedUntracked.has(entry.path);
                  return (
                    <li key={entry.path}>
                      <label className="flex items-center gap-2">
                        <Checkbox
                          checked={checked}
                          disabled={item.status !== "pending" || deciding}
                          onCheckedChange={(next) => {
                            setSelectedUntracked((prev) => {
                              const copy = new Set(prev);
                              if (next === true) copy.add(entry.path);
                              else copy.delete(entry.path);
                              return copy;
                            });
                          }}
                        />
                        <span>{entry.path}</span>
                        {entry.suggested ? (
                          <Badge variant="outline">
                            <T>requested</T>
                          </Badge>
                        ) : null}
                      </label>
                    </li>
                  );
                }}
              </ReviewList>
            </div>
          ) : null}

          {preflight.omittedFiles.length > 0 ? (
            <div className="space-y-1">
              <p className="font-medium text-muted-foreground">
                <T>
                  Excluded / protected files (<Var>{preflight.omittedFiles.length}</Var>, never
                  selectable):
                </T>
              </p>
              <ReviewList entries={preflight.omittedFiles} preview={10}>
                {(entry) => (
                  <li key={`${entry.reason}:${entry.path}`} className="text-muted-foreground">
                    {entry.path} ({entry.reason})
                  </li>
                )}
              </ReviewList>
            </div>
          ) : null}
        </div>
      ) : null}

      {item.result ? (
        <div className="rounded border border-border bg-muted/30 p-2.5 text-xs">
          <p className="font-medium">
            <T>
              Published (
              <Var>{item.result.mode === "wip_snapshot" ? gt`WIP snapshot` : gt`branch`}</Var>)
              {" · "}Ownership: <Var>{item.result.ownership}</Var>
            </T>
          </p>
          <p className="font-mono text-muted-foreground">
            {item.result.remoteDisplay} · {item.result.ref} @ {item.result.sha.slice(0, 12)}
          </p>
          {item.result.mayHoldUnreviewedCommits ? (
            <p role="alert" className="text-warning-foreground">
              <T>
                The remote may have received commits that the review did not show, because another
                branch there changed during the push or could not be compared. Check the branch
                there.
              </T>
            </p>
          ) : null}
        </div>
      ) : null}

      {item.status === "pending" ? (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {item.intent === "takeover" ? (
            <Button
              size="sm"
              variant="default"
              disabled={!canHandOver || deciding || inspecting}
              onClick={() => {
                void submitDecision("hand_over");
              }}
            >
              <T>Hand over branch</T>
            </Button>
          ) : (
            <Button
              size="sm"
              variant="default"
              disabled={!canPushBranch || deciding || inspecting}
              onClick={() => {
                void submitDecision("push_branch");
              }}
            >
              <T>Push branch</T>
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            disabled={!canPushWip || deciding || inspecting}
            onClick={() => {
              void submitDecision("push_wip_snapshot");
            }}
          >
            <T>Push WIP snapshot</T>
          </Button>
          <div className="flex min-w-44 flex-1 items-center gap-2">
            <Input
              size="sm"
              placeholder={gt`Optional deny reason`}
              value={denyReason}
              disabled={deciding}
              onChange={(event) => setDenyReason(event.target.value)}
            />
            <Button
              size="sm"
              variant="destructive"
              disabled={deciding}
              onClick={() => {
                void submitDecision("deny");
              }}
            >
              <T>Deny</T>
            </Button>
          </div>
        </div>
      ) : item.status === "executing" ? (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <p className="min-w-44 flex-1 text-xs text-muted-foreground">
            <T>
              Publishing is running, or it was interrupted and its outcome is not known yet. If this
              does not settle, you can end the request.
            </T>
          </p>
          <Button
            size="sm"
            variant="outline"
            disabled={deciding}
            onClick={() => {
              void submitDecision("deny");
            }}
          >
            <T>End as unknown</T>
          </Button>
        </div>
      ) : outcomeUnknown ? (
        <p className="text-xs text-warning-foreground">
          <T>
            It is not known whether this was published. Check the remote before you publish it
            again.
          </T>
        </p>
      ) : item.denyReason ? (
        <p className="text-xs text-muted-foreground">
          <T>
            Deny reason: <Var>{item.denyReason}</Var>
          </T>
        </p>
      ) : item.failureCode ? (
        <p className="text-xs text-destructive">
          <T>
            Failure: <Var>{item.failureCode}</Var>
          </T>
        </p>
      ) : null}
    </article>
  );
}
