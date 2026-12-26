import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";

import { orchestrationEnvironment } from "../../state/orchestration";
import { threadOutboxManager } from "../../state/thread-outbox";
import { environmentThreadShells } from "../../state/threads";

/** A thread, queued edit or question draft's thread; null for a draft that has no thread yet. */
function draftThreadId(draftKey: string, environmentId: EnvironmentId): ThreadId | null {
  if (!draftKey.startsWith(`${environmentId}:`)) return null;
  const [local = ""] = draftKey.slice(environmentId.length + 1).split("~queued-edit~");
  const question = /^question-%22(.*?)%22-/.exec(local);
  return ThreadId.make(question ? decodeURIComponent(question[1]!) : local);
}

/**
 * Whether a draft's files may go to its computer. A thread deleted on another device keeps its
 * draft here, so the computer is asked about any thread the list does not show. A failed lookup
 * says nothing about the thread, so it holds nothing back.
 */
export function draftThreadTakesFiles(
  get: Atom.AtomContext,
  draftKey: string,
  environmentId: EnvironmentId,
): boolean {
  const threadId = draftThreadId(draftKey, environmentId);
  if (threadId === null) return true;
  const ref = { environmentId, threadId };
  if (get(environmentThreadShells.threadShellAtom(ref)) !== null) return true;
  // Its first message has not left yet.
  const queued = get(threadOutboxManager.queuedMessagesByThreadKeyAtom);
  if (queued[`${environmentId}:${threadId}`]?.length) return true;
  const found = get(
    orchestrationEnvironment.threadLinkMetadata({
      environmentId,
      input: { threadIds: [threadId] },
    }),
  );
  if (AsyncResult.isFailure(found)) return true;
  return AsyncResult.isSuccess(found) && found.value[threadId] !== undefined;
}
