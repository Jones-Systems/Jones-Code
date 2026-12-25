import { ProviderSessionId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderRuntimeBinding } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import { isOrchestrationV2WorkActive } from "@t3tools/contracts/orchestrationV2";
import type { ProviderAdapterEvent } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

export class WriterRetirementError extends Schema.TaggedError<WriterRetirementError>()(
  "WriterRetirementError",
  { providerSessionId: ProviderSessionId, cause: Schema.Defect() },
) {
  override get message(): string {
    return "The previous native writer could not be retired.";
  }
}

export interface Retirement {
  readonly source: object;
  readonly scope: Scope.Closeable;
  readonly providerSessionId: ProviderSessionId;
  readonly threadIds: ReadonlySet<ThreadId>;
  readonly kind: "session" | "opening" | "transfer";
  readonly sessionWide: boolean;
  readonly conversationKey?: string;
  readonly bindings: ReadonlyArray<ProviderRuntimeBinding>;
  readonly completion: Deferred.Deferred<void, WriterRetirementError>;
}

/** A question or approval still open for a person, in any of the records that carry it. */
export function waitsForPerson(event: ProviderAdapterEvent): boolean {
  switch (event.type) {
    case "runtime_request.updated":
      return event.runtimeRequest.status === "pending";
    case "node.updated":
      return event.node.runtimeRequestId !== null && isOrchestrationV2WorkActive(event.node.status);
    case "turn_item.updated":
      return (
        (event.turnItem.type === "approval_request" ||
          event.turnItem.type === "user_input_request") &&
        isOrchestrationV2WorkActive(event.turnItem.status)
      );
    default:
      return false;
  }
}

const equivalentBinding = Schema.toEquivalence(ProviderRuntimeBinding);

export function receiptMatches(
  captured: ProviderRuntimeBinding,
  received: ProviderRuntimeBinding,
): boolean {
  return equivalentBinding(captured, received);
}

export function makeRetirementLedger() {
  const pending = new Set<Retirement>();
  // Completion releases pending proof, but a transferred producer/thread incarnation stays fenced.
  const retiredWriters = new WeakMap<object, Set<ThreadId>>();
  // A person let this thread start without proof that the writer ended. Nothing here is proof: the
  // writer never serves the thread again, and its retirement keeps fencing its own session.
  const abandonedWriters = new WeakMap<object, Set<ThreadId>>();
  const holdsThread = (record: Retirement, threadId: ThreadId) =>
    record.threadIds.has(threadId) && abandonedWriters.get(record.source)?.has(threadId) !== true;
  // A close that failed with no later proof to observe. Waiting on it cannot help.
  const unprovable = new WeakSet<Scope.Closeable>();
  const retain = (input: Omit<Retirement, "completion">): Retirement => {
    if (input.kind === "transfer") {
      const threads = retiredWriters.get(input.source) ?? new Set<ThreadId>();
      for (const threadId of input.threadIds) threads.add(threadId);
      retiredWriters.set(input.source, threads);
    }
    const existing = [...pending].find(
      (record) =>
        record.source === input.source &&
        record.kind === input.kind &&
        record.scope === input.scope &&
        record.bindings.length === input.bindings.length &&
        record.bindings.every((binding, index) =>
          equivalentBinding(binding, input.bindings[index]!),
        ) &&
        record.threadIds.size === input.threadIds.size &&
        [...input.threadIds].every((threadId) => record.threadIds.has(threadId)),
    );
    if (existing !== undefined) return existing;
    const record = { ...input, completion: Deferred.makeUnsafe<void, WriterRetirementError>() };
    pending.add(record);
    return record;
  };
  const complete = (record: Retirement) =>
    Effect.sync(() => pending.delete(record)).pipe(
      Effect.andThen(Deferred.succeed(record.completion, undefined)),
      Effect.asVoid,
    );
  return {
    retain,
    complete,
    retiredWriter: (source: object, threadId: ThreadId) =>
      retiredWriters.get(source)?.has(threadId) === true ||
      abandonedWriters.get(source)?.has(threadId) === true,
    abandon: (input: {
      readonly providerSessionId: ProviderSessionId;
      readonly threadId: ThreadId;
      readonly live: object | undefined;
    }) => {
      const sources = [...pending]
        .filter((record) => record.providerSessionId === input.providerSessionId)
        .map((record) => record.source);
      for (const source of input.live === undefined ? sources : [...sources, input.live]) {
        const threads = abandonedWriters.get(source) ?? new Set<ThreadId>();
        abandonedWriters.set(source, threads.add(input.threadId));
      }
    },
    abandoned: (source: object, threadId: ThreadId) =>
      abandonedWriters.get(source)?.has(threadId) === true,
    pendingConversation: (threadId: ThreadId, destinationKey: string | undefined) =>
      [...pending].filter(
        (record) =>
          record.conversationKey !== undefined &&
          holdsThread(record, threadId) &&
          (destinationKey === undefined || destinationKey === record.conversationKey),
      ),
    /** Session teardowns still closing this thread's previous runtime, on any provider. */
    pendingClosures: (threadId: ThreadId) =>
      [...pending].filter(
        (record) =>
          record.kind !== "transfer" &&
          holdsThread(record, threadId) &&
          !unprovable.has(record.scope),
      ),
    /** The scope's close failed and nothing can still prove its writer ended; it stays fenced. */
    markUnprovable: (scope: Scope.Closeable) => {
      unprovable.add(scope);
    },
    /** Unfinished retirements holding this thread, whichever session owns them. */
    pendingForThread: (threadId: ThreadId) =>
      [...pending].some((record) => holdsThread(record, threadId)),
    /** Any unfinished retirement of this session's runtime or of this thread's writer. */
    pendingFor: (input: {
      readonly providerSessionId: ProviderSessionId;
      readonly threadId: ThreadId;
    }) =>
      [...pending].some(
        (record) =>
          record.providerSessionId === input.providerSessionId ||
          record.threadIds.has(input.threadId),
      ),
    completeScope: (scope: Scope.Closeable) =>
      Effect.forEach(
        [...pending].filter((record) => record.scope === scope),
        complete,
        { discard: true },
      ),
    find: (providerSessionId: ProviderSessionId, threadId?: ThreadId, kind?: Retirement["kind"]) =>
      [...pending].find(
        (record) =>
          record.providerSessionId === providerSessionId &&
          (kind === undefined || record.kind === kind) &&
          (threadId === undefined || record.threadIds.has(threadId)),
      ),
    blocks: (input: {
      readonly providerSessionId: ProviderSessionId;
      readonly threadId: ThreadId;
      readonly source?: object | undefined;
      readonly destinationKey?: string | undefined;
    }) =>
      [...pending].some(
        (record) =>
          (holdsThread(record, input.threadId) &&
            (record.conversationKey === undefined ||
              input.destinationKey === undefined ||
              input.destinationKey === record.conversationKey)) ||
          (record.providerSessionId === input.providerSessionId &&
            (record.sessionWide || record.source !== input.source)),
      ),
  };
}
