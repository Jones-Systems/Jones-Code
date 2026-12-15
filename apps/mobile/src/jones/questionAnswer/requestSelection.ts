import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useLayoutEffect, useMemo } from "react";

import { appAtomRegistry } from "../../state/atom-registry";

interface RequestSelection {
  readonly requestIds: readonly RuntimeRequestId[];
  readonly requestId: RuntimeRequestId;
}

export function reconcileRequestSelection(
  previous: RequestSelection | undefined,
  requestIds: readonly RuntimeRequestId[],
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
  if (survivingIds.has(previous.requestId)) {
    return { requestIds, requestId: previous.requestId };
  }
  const previousIndex = previous.requestIds.indexOf(previous.requestId);
  const next = previous.requestIds.slice(previousIndex + 1).find((id) => survivingIds.has(id));
  const prior = previous.requestIds.slice(0, previousIndex).findLast((id) => survivingIds.has(id));
  return { requestIds, requestId: next ?? prior ?? first };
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
  requests: readonly { readonly requestId: RuntimeRequestId }[] | null,
) {
  const threadKey = thread === null ? null : JSON.stringify([thread.environmentId, thread.id]);
  const selections = useAtomValue(selectionsAtom);
  const requestIds = useMemo(() => requests?.map((request) => request.requestId), [requests]);
  const selection =
    threadKey === null || requestIds === undefined
      ? undefined
      : reconcileRequestSelection(selections.get(threadKey), requestIds);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep the committed request order in the scoped registry for finding a surviving neighbor after projection updates.
  useLayoutEffect(() => {
    // A missing projection during navigation or reconnect is not a resolution.
    if (threadKey !== null && requestIds !== undefined) {
      updateSelection(threadKey, (current) => reconcileRequestSelection(current, requestIds));
    }
  }, [threadKey, requestIds]);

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
