import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  reportedScheduledRunStatus,
  type ScheduledTask,
  type ScheduledTaskListResult,
} from "@t3tools/contracts/scheduledTask";
import * as Option from "effect/Option";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentThreadShell } from "../../state/models.ts";
import {
  resolveThreadListStatus,
  resolveThreadRequest,
  type ThreadListStatusInput,
} from "../../state/threadStatus.ts";
import { latestLiveSubscriptionValue, toLiveSubscriptionState } from "../liveSubscription.ts";

/** Missed checks after which a result no longer says anything about now. */
const STALE_AFTER_INTERVALS = 3;
/** For watchers that run at set times or on request rather than on an interval. */
const STALE_WITHOUT_INTERVAL_MS = 3 * 86_400_000;

export type MainAction = "needs_you" | "diagnosing" | "fix_open" | "reported";
/** Why a main cannot be called green or broken right now. */
export type MainDoubt = "disconnected" | "stale" | "unreported";

/** An enabled scheduled task whose gate has reported a main status. */
export interface MainWatcher {
  readonly environmentId: EnvironmentId;
  readonly task: Pick<
    ScheduledTask,
    | "id"
    | "threadId"
    | "schedule"
    | "lastRunAt"
    | "lastRunStatus"
    | "lastRunQueued"
    | "lastRunInProgress"
  > & { readonly mainStatus: NonNullable<ScheduledTask["mainStatus"]> };
  readonly thread: (ThreadListStatusInput & Pick<EnvironmentThreadShell, "pullRequests">) | null;
}

export interface MainRow {
  readonly key: string;
  /** The repository's own name, or as much more as it takes to tell two rows apart. */
  readonly name: string;
  readonly state: "red" | "unknown" | "green";
  readonly doubt: MainDoubt | null;
  /** A doubtful main that was broken when last checked. */
  readonly lastSeenRed: boolean;
  readonly action: MainAction | null;
  readonly threadRef: ScopedThreadRef | null;
  readonly runUrl: string | null;
  readonly failure: string | null;
  readonly redSince: string | null;
  /** When the last red or green result was decided; null when there has been none. */
  readonly asOf: string | null;
  readonly checkedAt: string;
}

export interface Mains {
  readonly tone: "red" | "unknown" | "green";
  readonly red: ReadonlyArray<MainRow>;
  readonly unknown: ReadonlyArray<MainRow>;
  readonly green: ReadonlyArray<MainRow>;
  /** The oldest result still counted as red or green, so an old one never looks current. */
  readonly oldestAsOf: string | null;
  readonly lastCheckedAt: string;
}

/** Combines the watchers of the environments in `key`, one environment ID per line. */
export function createMainWatchersAtom(input: {
  readonly scheduledTasks: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<ScheduledTaskListResult, unknown>>;
  readonly threadShell: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
}) {
  return Atom.family((key: string) =>
    Atom.make((get): ReadonlyArray<MainWatcher> =>
      (key === "" ? [] : (key.split("\n") as EnvironmentId[])).flatMap((environmentId) => {
        const latest = latestLiveSubscriptionValue(
          toLiveSubscriptionState(get(input.scheduledTasks(environmentId))),
        );
        if (Option.isNone(latest)) return [];
        return latest.value.tasks.flatMap(({ mainStatus, ...task }) =>
          task.enabled && mainStatus !== undefined
            ? {
                environmentId,
                task: { ...task, mainStatus },
                thread:
                  task.threadId === null
                    ? null
                    : get(input.threadShell({ environmentId, threadId: task.threadId })),
              }
            : [],
        );
      }),
    ).pipe(Atom.withLabel(`jones:main-watchers:${key}`)),
  );
}

function doubtOf(watcher: MainWatcher, connected: boolean, nowMs: number): MainDoubt | null {
  if (!connected) return "disconnected";
  const { mainStatus, schedule } = watcher.task;
  const maxAgeMs =
    schedule.type === "interval"
      ? STALE_AFTER_INTERVALS * schedule.everyMs
      : STALE_WITHOUT_INTERVAL_MS;
  // Written so that a time that cannot be read is stale too.
  if (!(nowMs - Date.parse(mainStatus.checkedAt) <= maxAgeMs)) return "stale";
  return mainStatus.state === "unknown" ? "unreported" : null;
}

function actionOf({ task, thread }: MainWatcher): MainAction | null {
  const { mainStatus } = task;
  const run = reportedScheduledRunStatus(task);
  if (thread !== null && resolveThreadRequest(thread) !== null) return "needs_you";
  const status = thread === null ? null : resolveThreadListStatus(thread);
  if (status === "working" || status === "preparing" || run === "running") return "diagnosing";
  const repository = mainStatus.repository.toLowerCase();
  if (
    thread?.pullRequests.some(
      (link) =>
        link.source !== "stack-dismissed" &&
        link.snapshot?.state === "open" &&
        link.repository.toLowerCase() === repository,
    )
  ) {
    return "fix_open";
  }
  const brokeAt = Date.parse(mainStatus.redSince ?? mainStatus.finishedAt ?? "");
  return mainStatus.state === "red" &&
    run === "succeeded" &&
    task.lastRunAt !== null &&
    Date.parse(task.lastRunAt) >= brokeAt
    ? "reported"
    : null;
}

function toRow(watcher: MainWatcher, connected: boolean, nowMs: number): MainRow {
  const { mainStatus, threadId } = watcher.task;
  const doubt = doubtOf(watcher, connected, nowMs);
  const state = doubt === null ? mainStatus.state : "unknown";
  return {
    key: `${mainStatus.repository.toLowerCase()} ${mainStatus.branch}`,
    name: mainStatus.repository.slice(mainStatus.repository.indexOf("/") + 1),
    state,
    doubt,
    lastSeenRed: doubt !== null && mainStatus.state === "red",
    // A disconnected environment's threads may have moved on since.
    action: state === "green" || !connected ? null : actionOf(watcher),
    threadRef: threadId === null ? null : { environmentId: watcher.environmentId, threadId },
    runUrl: mainStatus.runUrl,
    failure: mainStatus.failure,
    redSince: mainStatus.redSince,
    asOf: mainStatus.finishedAt ?? (mainStatus.state === "unknown" ? null : mainStatus.checkedAt),
    checkedAt: mainStatus.checkedAt,
  };
}

const byName = (a: MainRow, b: MainRow) => a.name.localeCompare(b.name);
const since = (row: MainRow) => Date.parse(row.redSince ?? "") || Number.POSITIVE_INFINITY;
/** The owner's own work first, then the longest break. */
const byUrgency = (a: MainRow, b: MainRow) =>
  Number(b.action === "needs_you") - Number(a.action === "needs_you") ||
  Math.sign(since(a) - since(b)) ||
  byName(a, b);

/** Null when nothing watches a main. Two watchers of one main count once, by the better evidence. */
export function buildMains(
  watchers: ReadonlyArray<MainWatcher>,
  isConnected: (environmentId: EnvironmentId) => boolean,
  nowMs: number,
): Mains | null {
  const best = new Map<string, { readonly row: MainRow; readonly watcher: MainWatcher }>();
  for (const watcher of watchers) {
    const row = toRow(watcher, isConnected(watcher.environmentId), nowMs);
    const other = best.get(row.key)?.row;
    const better =
      other === undefined ||
      ((row.doubt === null) === (other.doubt === null)
        ? Date.parse(row.checkedAt) > Date.parse(other.checkedAt)
        : row.doubt === null);
    if (better) best.set(row.key, { row, watcher });
  }
  if (best.size === 0) return null;

  const entries = [...best.values()];
  const rows = entries.map(({ row, watcher }): MainRow => {
    const { repository, branch } = watcher.task.mainStatus;
    const sameName = entries.filter((entry) => entry.row.name === row.name);
    if (sameName.length === 1) return row;
    const branches = sameName.filter(
      (entry) =>
        entry.watcher.task.mainStatus.repository.toLowerCase() === repository.toLowerCase(),
    );
    return { ...row, name: branches.length === 1 ? repository : `${repository} · ${branch}` };
  });

  const red = rows.filter((row) => row.state === "red").toSorted(byUrgency);
  const unknown = rows.filter((row) => row.state === "unknown").toSorted(byUrgency);
  const green = rows.filter((row) => row.state === "green").toSorted(byName);
  const earliest = (times: ReadonlyArray<string>) =>
    times.toSorted((a, b) => Date.parse(a) - Date.parse(b));
  return {
    tone: red.length > 0 ? "red" : unknown.length > 0 ? "unknown" : "green",
    red,
    unknown,
    green,
    oldestAsOf: earliest([...red, ...green].flatMap((row) => row.asOf ?? []))[0] ?? null,
    lastCheckedAt: earliest(rows.map((row) => row.checkedAt)).at(-1)!,
  };
}
