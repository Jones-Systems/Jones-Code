import { RegistryContext } from "@effect/atom-react";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useCallback, useContext, useLayoutEffect, useMemo, useRef } from "react";

import { threadRowPermissionsAtom } from "../../state/thread-row-permissions-atom";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { canMarkThreadUnread, createMarkUnreadCommit } from "./policy";

const commitMarkUnread = createMarkUnreadCommit();

export function useThreadMarkUnread(input: {
  readonly thread: EnvironmentThreadShell;
  readonly canOperate: boolean;
  readonly preview: boolean;
  readonly onFailure: (error: unknown) => void;
}) {
  const registry = useContext(RegistryContext);
  const { environmentId, id: threadId } = input.thread;
  const target = useMemo(() => ({ environmentId, threadId }), [environmentId, threadId]);
  const liveTarget = useRef<typeof target | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- binds delayed native menu and swipe callbacks to the mounted row identity
  useLayoutEffect(() => {
    liveTarget.current = input.preview ? null : target;
    return () => {
      liveTarget.current = null;
    };
  }, [input.preview, target]);

  const { onFailure } = input;
  const commit = useCallback(
    () =>
      commitMarkUnread({
        target,
        currentTarget: liveTarget.current,
        readLive: (ref) => ({
          thread: registry.get(environmentThreadShells.threadShellAtom(ref)),
          canOperate:
            registry.get(threadRowPermissionsAtom).get(ref.environmentId)?.canOperateThread ===
            true,
        }),
        dispatch: (ref) =>
          runAtomCommand(
            registry,
            threadEnvironment.markUnread,
            { environmentId: ref.environmentId, input: { threadId: ref.threadId } },
            { reportFailure: false },
          ).then((result) => {
            if (result._tag === "Failure") onFailure(squashAtomCommandFailure(result));
          }),
      }),
    [onFailure, registry, target],
  );
  return {
    available: !input.preview && canMarkThreadUnread(input.thread, input.canOperate),
    commit,
  };
}
