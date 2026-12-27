import { ProviderSessionId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderRuntimeBinding } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

export class WriterRetirementError extends Schema.TaggedError<WriterRetirementError>()(
  "WriterRetirementError",
  {
    providerSessionId: ProviderSessionId,
    cause: Schema.Defect(),
    writerTreeUnverified: Schema.optional(Schema.Literal(true)),
  },
) {
  override get message(): string {
    if (this.writerTreeUnverified)
      return "Jones Code could not verify that the previous Claude session and its child processes stopped. Return to the original account or close the previous session before trying again.";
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
    // A definite pre-close refusal did not retire this writer. Existing waiters still fail.
    withdrawTransfer: (record: Retirement) => {
      if (record.kind !== "transfer" || !pending.delete(record)) return false;
      for (const threadId of record.threadIds) retiredWriters.get(record.source)?.delete(threadId);
      return true;
    },
    retiredWriter: (source: object, threadId: ThreadId) =>
      retiredWriters.get(source)?.has(threadId) === true,
    pendingConversation: (threadId: ThreadId, destinationKey: string | undefined) =>
      [...pending].filter(
        (record) =>
          record.conversationKey !== undefined &&
          record.threadIds.has(threadId) &&
          (destinationKey === undefined || destinationKey === record.conversationKey),
      ),
    // A transfer removes its attachment before the adapter answers. If the stream dies
    // during that call the session close still owns the same writer, even after a refusal.
    threadsForClose: (scope: Scope.Closeable, attached: ReadonlySet<ThreadId>) => {
      const threads = new Set(attached);
      for (const record of pending)
        if (record.scope === scope && record.kind === "transfer")
          for (const thread of record.threadIds) threads.add(thread);
      return threads;
    },
    /** Session teardowns still closing this thread's previous runtime, on any provider. */
    pendingClosures: (threadId: ThreadId) =>
      [...pending].filter(
        (record) =>
          record.kind !== "transfer" &&
          record.threadIds.has(threadId) &&
          !unprovable.has(record.scope),
      ),
    /** The scope's close failed and nothing can still prove its writer ended; it stays fenced. */
    markUnprovable: (scope: Scope.Closeable) => {
      unprovable.add(scope);
    },
    /** Unfinished retirements holding this thread, whichever session owns them. */
    pendingForThread: (threadId: ThreadId) =>
      [...pending].some((record) => record.threadIds.has(threadId)),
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
          (record.threadIds.has(input.threadId) &&
            (record.conversationKey === undefined ||
              input.destinationKey === undefined ||
              input.destinationKey === record.conversationKey)) ||
          (record.providerSessionId === input.providerSessionId &&
            (record.sessionWide || record.source !== input.source)),
      ),
  };
}
