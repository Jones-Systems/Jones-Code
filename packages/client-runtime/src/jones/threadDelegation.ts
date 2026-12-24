import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { sideChatRequest, subagentRequest } from "@t3tools/shared/jones/threadAttention";
import * as Atom from "effect/reactivity/Atom";
import { threadKey } from "../state/entities.ts";
import { delegatedChildIsWorking } from "../state/models.ts";

type Thread = OrchestrationV2ThreadShell;

interface DelegatedTask {
  readonly thread: Thread;
  readonly parent: NonNullable<Thread["delegatedFrom"]>;
  readonly request: ReturnType<typeof subagentRequest>;
  readonly working: boolean;
}

interface DelegationInputs {
  readonly tasks: ReadonlyArray<DelegatedTask>;
  readonly children: ReadonlyArray<Thread>;
}

function sameTask(before: DelegatedTask, after: DelegatedTask): boolean {
  return (
    before === after ||
    (before.thread.id === after.thread.id &&
      before.parent.environmentId === after.parent.environmentId &&
      before.parent.threadId === after.parent.threadId &&
      before.request === after.request &&
      before.working === after.working)
  );
}

function sameChild(before: Thread, after: Thread): boolean {
  return (
    before === after ||
    (before.id === after.id &&
      before.lineage.parentThreadId === after.lineage.parentThreadId &&
      before.lineage.relationshipToParent === after.lineage.relationshipToParent &&
      before.lineage.sideChat === after.lineage.sideChat &&
      subagentRequest(before) === subagentRequest(after) &&
      sideChatRequest(before) === sideChatRequest(after))
  );
}

// Only for attention and membership. Retained shells can have old titles and counts.
// Parent existence, archive and settlement still come from the live parent index.
export function createDelegationInputsAtom(
  environmentThreadsAtom: (id: EnvironmentId) => Atom.Atom<ReadonlyArray<Thread>>,
) {
  return Atom.family((environmentId: EnvironmentId) => {
    const bySource = new WeakMap<Thread, DelegatedTask>();
    let previous: DelegationInputs = { tasks: [], children: [] };
    return Atom.make((get) => {
      const tasks: DelegatedTask[] = [];
      const children: Thread[] = [];
      for (const thread of get(environmentThreadsAtom(environmentId))) {
        // Keep a single list in snapshot order for the child indicators. The local
        // request walk follows only subagents and side chats within this list.
        const parent = thread.delegatedFrom;
        if (
          parent !== undefined ||
          thread.lineage.relationshipToParent === "subagent" ||
          thread.lineage.sideChat === true
        ) {
          children.push(thread);
        }
        if (parent === undefined) continue;
        let task = bySource.get(thread);
        if (task === undefined) {
          task = {
            thread,
            parent,
            request: subagentRequest(thread),
            working:
              parent.environmentId !== environmentId &&
              thread.archivedAt === null &&
              delegatedChildIsWorking(thread),
          };
          bySource.set(thread, task);
        }
        tasks.push(task);
      }
      if (
        previous.tasks.length === tasks.length &&
        previous.children.length === children.length &&
        tasks.every((task, index) => sameTask(previous.tasks[index]!, task)) &&
        children.every((child, index) => sameChild(previous.children[index]!, child))
      ) {
        return previous;
      }
      previous = { tasks, children };
      return previous;
    }).pipe(Atom.withLabel(`environment-delegation-inputs:${environmentId}`));
  });
}

export const asksParent = (thread: Thread) =>
  subagentRequest(thread) !== null || sideChatRequest(thread) !== null;

export function childLinksByParent(
  environmentIds: Iterable<EnvironmentId>,
  childrenOf: (environmentId: EnvironmentId) => ReadonlyArray<Thread>,
) {
  const children = new Map<
    string,
    Array<{ environmentId: EnvironmentId; threadId: ThreadId; asking: boolean }>
  >();
  for (const environmentId of environmentIds) {
    for (const thread of childrenOf(environmentId)) {
      const { parentThreadId, relationshipToParent, sideChat } = thread.lineage;
      const parent =
        parentThreadId !== null && (relationshipToParent === "subagent" || sideChat === true)
          ? { environmentId, threadId: parentThreadId }
          : thread.delegatedFrom;
      if (parent === undefined) continue;
      const key = threadKey(parent);
      const child = { environmentId, threadId: thread.id, asking: asksParent(thread) };
      const siblings = children.get(key);
      if (siblings) siblings.push(child);
      else children.set(key, [child]);
    }
  }
  return children;
}
