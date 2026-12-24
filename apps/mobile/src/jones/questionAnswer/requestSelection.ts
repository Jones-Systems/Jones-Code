import { useAtomValue } from "@effect/atom-react";
import {
  pendingUserInputPriority,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { useLayoutEffect, useMemo } from "react";

import { appAtomRegistry } from "../../state/atom-registry";

interface RequestSelection {
  readonly requestIds: readonly RuntimeRequestId[];
  readonly requestId: RuntimeRequestId;
}

type RequestPriorities = ReadonlyMap<RuntimeRequestId, number>;

/**
 * Keeps the selected request, or its nearest surviving neighbor, unless a request that just
 * arrived outranks it in `priorities` (lower first): then the most urgent arrival is selected, so
 * a blocking request is not hidden behind an older card the user had open.
 */
export function reconcileRequestSelection(
  previous: RequestSelection | undefined,
  requestIds: readonly RuntimeRequestId[],
  priorities?: RequestPriorities,
): RequestSelection | undefined {
  const first = requestIds[0];
  if (first === undefined) return undefined;
  if (!previous) return { requestIds, requestId: first };
  if (
    previous.requestIds.length === requestIds.length &&
    previous.requestIds.every((id, index) => id === requestIds[index])
  ) {
    return previous;
  }

  const survivingIds = new Set(requestIds);
  let requestId: RuntimeRequestId;
  if (survivingIds.has(previous.requestId)) {
    requestId = previous.requestId;
  } else {
    const previousIndex = previous.requestIds.indexOf(previous.requestId);
    const next = previous.requestIds.slice(previousIndex + 1).find((id) => survivingIds.has(id));
    const prior = previous.requestIds
      .slice(0, previousIndex)
      .findLast((id) => survivingIds.has(id));
    requestId = next ?? prior ?? first;
  }
  const kept = priorities?.get(requestId);
  if (kept !== undefined) {
    const knownIds = new Set(previous.requestIds);
    let urgent: { readonly id: RuntimeRequestId; readonly priority: number } | undefined;
    for (const id of requestIds) {
      const priority = priorities?.get(id);
      if (knownIds.has(id) || priority === undefined || priority >= (urgent?.priority ?? kept))
        continue;
      urgent = { id, priority };
    }
    if (urgent) requestId = urgent.id;
  }
  return { requestIds, requestId };
}

export function moveRequestSelection(
  selection: RequestSelection,
  direction: -1 | 1,
): RequestSelection {
  const index = selection.requestIds.indexOf(selection.requestId);
  const requestId = selection.requestIds[index + direction];
  return requestId === undefined ? selection : { ...selection, requestId };
}

const selectionsAtom = Atom.make<ReadonlyMap<string, RequestSelection>>(new Map()).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:user-input-selection"),
);

function updateSelection(
  threadKey: string,
  update: (current: RequestSelection | undefined) => RequestSelection | undefined,
) {
  const selections = appAtomRegistry.get(selectionsAtom);
  const current = selections.get(threadKey);
  const next = update(current);
  if (next === current) return;
  const updated = new Map(selections);
  if (next) updated.set(threadKey, next);
  else updated.delete(threadKey);
  appAtomRegistry.set(selectionsAtom, updated);
}

export function useInputRequestSelection(
  thread: { readonly environmentId: EnvironmentId; readonly id: ThreadId } | null,
  requests:
    | readonly Pick<ThreadPendingUserInput, "requestId" | "questions" | "responseCapability">[]
    | null,
) {
  const threadKey = thread === null ? null : JSON.stringify([thread.environmentId, thread.id]);
  const selections = useAtomValue(selectionsAtom);
  const requestIds = useMemo(() => requests?.map((request) => request.requestId), [requests]);
  const priorities = useMemo(
    () =>
      new Map(
        requests?.map((request) => [request.requestId, pendingUserInputPriority(request)] as const),
      ),
    [requests],
  );
  const selection =
    threadKey === null || requestIds === undefined
      ? undefined
      : reconcileRequestSelection(selections.get(threadKey), requestIds, priorities);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep the committed request order in the scoped registry for finding a surviving neighbor after projection updates.
  useLayoutEffect(() => {
    // A missing projection during navigation or reconnect is not a resolution.
    if (threadKey !== null && requestIds !== undefined) {
      updateSelection(threadKey, (current) =>
        reconcileRequestSelection(current, requestIds, priorities),
      );
    }
  }, [threadKey, requestIds, priorities]);

  if (threadKey === null || !selection || selection.requestIds.length < 2) {
    return { requestId: selection?.requestId, pager: null };
  }
  const index = selection.requestIds.indexOf(selection.requestId);
  const count = selection.requestIds.length;
  const move = (direction: -1 | 1) => {
    updateSelection(threadKey, (current) =>
      current?.requestId === selection.requestId
        ? moveRequestSelection(current, direction)
        : current,
    );
  };
  return {
    requestId: selection.requestId,
    pager: {
      index,
      count,
      selectPrevious: index > 0 ? () => move(-1) : undefined,
      selectNext: index + 1 < count ? () => move(1) : undefined,
    },
  };
}

export type InputRequestPager = NonNullable<ReturnType<typeof useInputRequestSelection>["pager"]>;
