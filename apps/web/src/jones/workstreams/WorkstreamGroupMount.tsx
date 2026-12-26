import { startTransition, useLayoutEffect, useState, type ComponentProps } from "react";

/** Each newly mounted slot owns its update, so filling it doesn't render earlier groups again. */
function createGroupMountBatch(profileId: string | null) {
  const waiting = new Set<() => void>();
  let frame: number | null = null;
  let accepting = true;
  const next = () => {
    frame = null;
    const mount = waiting.values().next().value;
    if (mount) {
      waiting.delete(mount);
      startTransition(mount);
    }
    if (waiting.size > 0) frame = requestAnimationFrame(next);
  };
  const queue = {
    seal() {
      accepting = false;
    },
    enqueue(mount: () => void) {
      if (!accepting) return mount();
      waiting.add(mount);
      if (frame === null) frame = requestAnimationFrame(next);
      return () => {
        waiting.delete(mount);
        if (waiting.size === 0 && frame !== null) {
          cancelAnimationFrame(frame);
          frame = null;
        }
      };
    },
    // An explicit focus request must be able to find even the last row immediately.
    flush() {
      for (const mount of waiting) mount();
      waiting.clear();
    },
  };
  return { profileId, queue };
}

type Queue = ReturnType<typeof createGroupMountBatch>["queue"];

/** Only stagger groups entering on a profile switch. Startup and later edits stay synchronous. */
export function useGroupMountQueue(profileId: string | null) {
  const [batch, setBatch] = useState<{ profileId: string | null; queue: Queue | null }>({
    profileId,
    queue: null,
  });
  if (batch.profileId !== profileId) setBatch(createGroupMountBatch(profileId));
  // Child layout effects register this commit's new slots before the parent seals the batch.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- close the registration window after the switching commit
  useLayoutEffect(() => batch.queue?.seal(), [batch.queue]);
  return batch.queue;
}

export function WorkstreamGroupSlot({
  queue,
  ...props
}: ComponentProps<"div"> & { readonly queue: Queue | null }) {
  const [ready, setReady] = useState(queue === null);
  if (!ready && queue === null) setReady(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancel unmounted slots when another profile supersedes this one
  useLayoutEffect(() => {
    if (!ready) return queue?.enqueue(() => setReady(true));
  }, [ready, queue]);
  return ready ? <div {...props} /> : null;
}
