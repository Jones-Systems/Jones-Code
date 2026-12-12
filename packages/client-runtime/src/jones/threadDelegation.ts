import type { EnvironmentId, OrchestrationV2ThreadShell } from "@t3tools/contracts";
import { sideChatRequest, subagentRequest } from "@t3tools/shared/jones/threadAttention";
import { Atom } from "effect/reactivity";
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
        // The request walk flags a parent before looking it up. Only subagents
        // and side chats can supply another local hop, even for remote requests.
        if (
          thread.lineage.relationshipToParent === "subagent" ||
          thread.lineage.sideChat === true
        ) {
          children.push(thread);
        }
        const parent = thread.delegatedFrom;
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
