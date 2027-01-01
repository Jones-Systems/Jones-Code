import { useEffect } from "react";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { createChildThreadApprovalsAtom } from "@t3tools/client-runtime/state/thread-requests";
import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type EnvironmentCatalogState,
  enabledEnvironmentIds,
} from "@t3tools/client-runtime/state/connections";
import {
  arrayElementsEqual,
  parseThreadKey,
  threadKey,
} from "@t3tools/client-runtime/state/entities";
import {
  createEnvironmentThreadDetailAtoms,
  createEnvironmentThreadShellAtoms,
  createEnvironmentThreadStateAtoms,
  startIdleThreadPageSaver,
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
  createOlderSettledThreadAtoms,
  createThreadEnvironmentAtoms,
  createThreadFamilyAtoms,
} from "@t3tools/client-runtime/state/threads";
import { isBranchPullRequestLinkedElsewhere } from "@t3tools/client-runtime/thread-pull-requests";
import { type AtomCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Stream from "effect/Stream";

import { environmentCatalog } from "../connection/catalog";
import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { createRunningThreadSelector } from "../jones/desktopKeepAlive/selection";
import { browserPageSaveConnection } from "../jones/idlePageSaves/meteredConnection";
import { environmentPresentations } from "./presentation";
import { connectionAtomRuntime } from "../connection/runtime";
import { serverEnvironment } from "./server";
import { environmentShell, environmentSnapshotAtom } from "./shell";

export const threadFamilies = createThreadFamilyAtoms(
  connectionAtomRuntime,
  environmentShell.stateAtom,
);
export const olderSettledThreads = createOlderSettledThreadAtoms(
  connectionAtomRuntime,
  environmentShell.stateAtom,
);
const threadCommands = createThreadEnvironmentAtoms(
  connectionAtomRuntime,
  threadFamilies.snapshotAtom,
  environmentShell.commandHistoryAtom,
);
type Triage = "settle" | "unsettle" | "snooze" | "unsnooze" | "pin";
/** The last one sent in each thread, until its reply. */
const pendingTriages = new Map<string, { readonly action: Triage }>();
/** False once another press came in between: settle, un-settle or pin, settle must all be sent. */
export const isLatestPendingTriage = (thread: ScopedThreadRef, action: Triage) =>
  pendingTriages.get(scopedThreadKey(thread))?.action === action;
const triage = <Input extends { readonly threadId: ThreadId }, A, E>(
  action: Triage,
  command: AtomCommand<{ readonly environmentId: EnvironmentId; readonly input: Input }, A, E>,
): typeof command => ({
  ...command,
  run: (registry, target) => {
    const key = scopedThreadKey({ ...target, threadId: target.input.threadId });
    const press = { action };
    pendingTriages.set(key, press);
    const clear = Effect.sync(() => {
      if (pendingTriages.get(key) === press) pendingTriages.delete(key);
    });
    return command.run(registry, target).pipe(Effect.ensuring(clear));
  },
});
export const threadEnvironment = {
  ...threadCommands,
  settle: triage("settle", threadCommands.settle),
  unsettle: triage("unsettle", threadCommands.unsettle),
  snooze: triage("snooze", threadCommands.snooze),
  unsnooze: triage("unsnooze", threadCommands.unsnooze),
  // Pinning un-settles and wakes the thread.
  pin: triage("pin", threadCommands.pin),
};
const environmentThreads = createEnvironmentThreadStateAtoms(connectionAtomRuntime);
export const environmentThreadStateAtom = environmentThreads.stateAtom;
export const environmentThreadDetails = createEnvironmentThreadDetailAtoms(
  environmentThreads.stateAtom,
);

// The host can finish a message's run before its dispatch reply arrives. An ended run proves the
// host took the message, so the send settles instead of holding the composer and the thread's queue.
export const startComposerTurn: typeof threadEnvironment.startTurn = {
  label: threadEnvironment.startTurn.label,
  run: (registry, target) => {
    const dispatch = threadEnvironment.startTurn.run(registry, target);
    const { environmentId, input } = target;
    if (input.bootstrap) return dispatch;
    const runEnded = AtomRegistry.toStream(
      registry,
      environmentThreadDetails.stateAtom({ environmentId, threadId: input.threadId }),
    ).pipe(
      Stream.filter((state) =>
        Option.exists(state.data, (thread) =>
          thread.runs.some(
            (run) => run.userMessageId === input.message.messageId && run.completedAt !== null,
          ),
        ),
      ),
      Stream.runHead,
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.never,
          onSome: ({ sequence }) => Effect.succeed({ sequence }),
        }),
      ),
    );
    return Effect.raceFirst(dispatch, runEnded);
  },
};

export const environmentThreadShells = createEnvironmentThreadShellAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  snapshotAtom: threadEnvironment.snapshotAtom,
  shellStateAtom: environmentShell.stateValueAtom,
  threadFamilyAtom: threadFamilies.familyAtom,
  subagentsSourceAtom: environmentThreadDetails.subagentsSourceAtom,
  hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
  threadGroupsEnabledAtom: serverEnvironment.threadGroupsEnabledAtom,
});
export const childThreadApprovalsAtom = createChildThreadApprovalsAtom({
  childThreadInputsAtom: environmentThreadShells.childThreadInputsAtom,
  pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
});

const EMPTY_THREAD_STATE_ATOM = Atom.make(AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE)).pipe(
  Atom.withLabel("web-environment-thread:empty"),
);

export function useEnvironmentThread(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): EnvironmentThreadState {
  const result = useAtomValue(
    environmentId !== null && threadId !== null
      ? environmentThreads.stateAtom(environmentId, threadId)
      : EMPTY_THREAD_STATE_ATOM,
  );
  const state = AsyncResult.getOrElse(result, () => EMPTY_ENVIRONMENT_THREAD_STATE);
  return state;
}

const EMPTY_BACKGROUND_WORK_FRESHNESS = {
  detailAppliedSequence: null as number | null,
  shellSnapshotSequence: null as number | null,
  shell: null as OrchestrationV2ThreadShell | null,
};
const EMPTY_BACKGROUND_WORK_FRESHNESS_ATOM = Atom.make(EMPTY_BACKGROUND_WORK_FRESHNESS);
// Only crossing the shell watermark changes which terminal rows can clear a shell task.
// Publishing each tool item's sequence would render the entire chat for every status update.
function isDetailCurrent(value: typeof EMPTY_BACKGROUND_WORK_FRESHNESS) {
  return (
    value.detailAppliedSequence !== null &&
    value.shellSnapshotSequence !== null &&
    value.detailAppliedSequence >= value.shellSnapshotSequence
  );
}
const backgroundWorkFreshnessAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const ref = parseThreadKey(key);
    const state = Option.getOrNull(
      AsyncResult.value(get(environmentThreads.stateAtom(ref.environmentId, ref.threadId))),
    );
    const snapshot = get(environmentSnapshotAtom(ref.environmentId));
    return {
      detailAppliedSequence: state?.appliedSequence ?? null,
      shellSnapshotSequence: snapshot?.snapshotSequence ?? null,
      shell: snapshot?.threads.find((thread) => thread.id === ref.threadId) ?? null,
    };
  }).pipe(
    Atom.withEquality<typeof EMPTY_BACKGROUND_WORK_FRESHNESS>(
      (previous, next) =>
        previous.shell === next.shell &&
        previous.shellSnapshotSequence === next.shellSnapshotSequence &&
        isDetailCurrent(previous) === isDetailCurrent(next),
    ),
  ),
);

export function useThreadBackgroundWorkFreshness(
  ref: ScopedThreadRef | null,
  shell: OrchestrationV2ThreadShell | null,
) {
  const freshness = useAtomValue(
    ref === null
      ? EMPTY_BACKGROUND_WORK_FRESHNESS_ATOM
      : backgroundWorkFreshnessAtom(threadKey(ref)),
  );
  return {
    detailAppliedSequence: freshness.detailAppliedSequence,
    // Family/search rows have separate watermarks; the enclosing live shell cannot date them.
    shellSnapshotSequence:
      shell !== null && freshness.shell === shell ? freshness.shellSnapshotSequence : null,
  };
}

/** Whether another thread on this thread's shared checkout linked the branch pull request. */
export function useBranchPullRequestLinkedElsewhere(
  environmentId: EnvironmentId,
  thread: Pick<EnvironmentThreadShell, "projectId" | "worktreePath" | "pullRequests"> | null,
  pr: { readonly url: string; readonly number: number } | null | undefined,
): boolean {
  return useAtomValue(
    threadEnvironment.snapshotAtom(environmentId),
    (snapshot) =>
      snapshot !== null &&
      thread !== null &&
      pr != null &&
      isBranchPullRequestLinkedElsewhere(snapshot.threads, thread, pr),
  );
}

const isRunning = (status: string) =>
  status === "preparing" || status === "queued" || status === "starting" || status === "running";

type KeptThreads = ReadonlyMap<EnvironmentId, ReadonlySet<ThreadId>>;

function isDetailDone<E>(result: AsyncResult.AsyncResult<EnvironmentThreadState, E>): boolean {
  if (!AsyncResult.isSuccess(result)) return true;
  const { status, data, error } = result.value;
  if (status === "deleted" || Option.isSome(error)) return true;
  return (
    status === "live" &&
    !Option.exists(data, (thread) => thread.runs.some((run) => isRunning(run.status)))
  );
}

/**
 * Keep-alive only targets desktop-managed local backends (primary and local WSL):
 * remote, relay, and SSH-tunnel environments never spend bandwidth on it.
 */
export function localKeepAliveEnvironmentIds(
  catalog: EnvironmentCatalogState,
): ReadonlyArray<EnvironmentId> {
  const environmentIds: Array<EnvironmentId> = [];
  for (const environmentId of enabledEnvironmentIds(catalog)) {
    const entry = catalog.entries.get(environmentId);
    if (
      entry !== undefined &&
      (entry.target._tag === "PrimaryConnectionTarget" ||
        isDesktopLocalConnectionTarget(entry.target))
    ) {
      environmentIds.push(environmentId);
    }
  }
  return environmentIds;
}

export function createLocalKeepAliveEnvironmentIdsAtom(
  catalogValueAtom: Atom.Atom<EnvironmentCatalogState>,
) {
  let previous: ReadonlyArray<EnvironmentId> = [];
  return Atom.make((get): ReadonlyArray<EnvironmentId> => {
    const next = localKeepAliveEnvironmentIds(get(catalogValueAtom));
    if (arrayElementsEqual(previous, next)) return previous;
    previous = next;
    return next;
  }).pipe(Atom.withLabel("web-local-keep-alive-environment-ids"));
}

/** Keeps stopped threads mounted until their independent detail stream is live and also reports stopped. */
export function createRunningThreadKeepAliveAtom<E>(input: {
  readonly environmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  readonly threadsAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<Pick<OrchestrationV2ThreadShell, "id" | "status">>>;
  readonly stateAtom: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentThreadState, E>>;
}) {
  const runningThreadIdsAtom = Atom.family((environmentId: EnvironmentId) => {
    const selectRunning = createRunningThreadSelector(isRunning);
    return Atom.make((get) => selectRunning(get(input.threadsAtom(environmentId)))).pipe(
      Atom.withLabel(`web-running-thread-ids:${environmentId}`),
    );
  });

  return Atom.make((get): KeptThreads => {
    const previous = Option.getOrUndefined(get.self<KeptThreads>());
    const kept = new Map<EnvironmentId, ReadonlySet<ThreadId>>();
    for (const environmentId of get(input.environmentIdsAtom)) {
      const threadIds = new Set(get(runningThreadIdsAtom(environmentId)));
      for (const threadId of previous?.get(environmentId) ?? []) {
        if (threadIds.has(threadId)) continue;
        const stateAtom = input.stateAtom(environmentId, threadId);
        // A get dependency would hold stopped streams open until another change rebuilds this atom.
        if (isDetailDone(get.once(stateAtom))) continue;
        threadIds.add(threadId);
        get.subscribe(stateAtom, (state) => {
          if (isDetailDone(state)) get.refreshSelf();
        });
      }
      for (const threadId of threadIds) get.mount(input.stateAtom(environmentId, threadId));
      kept.set(environmentId, threadIds);
    }
    return kept;
  }).pipe(Atom.withLabel("web-running-thread-keep-alive"));
}

export const runningThreadKeepAliveAtom = createRunningThreadKeepAliveAtom({
  environmentIdsAtom: createLocalKeepAliveEnvironmentIdsAtom(environmentCatalog.catalogValueAtom),
  threadsAtom: environmentThreadShells.environmentThreadsAtom,
  stateAtom: environmentThreads.stateAtom,
});

/** Retains omitted shell relatives while the current thread view is mounted. */
export function useThreadFamily(
  environmentId: EnvironmentId | null,
  rootThreadId: ThreadId | null,
): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the family subscription for this mounted thread view
  useEffect(() => {
    if (environmentId !== null && rootThreadId !== null)
      return threadFamilies.mount(appAtomRegistry, environmentId, rootThreadId);
  }, [environmentId, rootThreadId]);
}

/** Saves a listed thread's latest page as it stops working, if likely opened and not metered. */
export const installIdleThreadPages = () =>
  startIdleThreadPageSaver({
    registry: appAtomRegistry,
    threadsAtom: environmentThreadShells.liveNavigationThreadShellsAtom,
    connection: browserPageSaveConnection,
    save: ({ environmentId, threadId }) =>
      void runAtomCommand(
        appAtomRegistry,
        threadEnvironment.saveLatestPage,
        { environmentId, input: { threadId } },
        { reportFailure: false },
      ),
  });
