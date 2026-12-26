import { ProjectId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadTimelineItem,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { lastReply } from "./FinalText.ts";
import {
  boxLaterRunId,
  boxRunId,
  captureThreadReads,
  delegateToBox,
  setupDelegation,
  taskResult,
} from "./RemoteDelegationHarness.testkit.ts";

const threadId = ThreadId.make("remote-thread");
const runId = RunId.make("task-run");
const item = (
  changes: Partial<OrchestratorMcpThreadTimelineItem> = {},
): OrchestratorMcpThreadTimelineItem => ({
  position: 0,
  visibility: "local",
  sourceThreadId: threadId,
  itemId: TurnItemId.make("reply"),
  runId,
  messageId: null,
  createdBy: null,
  creationSource: null,
  type: "assistant_message",
  status: "completed",
  title: null,
  text: "prefix",
  textTruncated: true,
  nextTextOffset: 6,
  updatedAt: "2026-10-22T00:00:00.000Z",
  ...changes,
});
const page = (
  items: ReadonlyArray<OrchestratorMcpThreadTimelineItem>,
  nextPosition: number | null = null,
  envelopeThreadId = threadId,
): OrchestratorMcpThreadReadResult => ({
  thread: {
    threadId: envelopeThreadId,
    projectId: ProjectId.make("remote-project"),
    title: "Remote task",
    createdBy: "user",
    creationSource: "web",
    status: "completed",
    latestRunId: runId,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    model: "synthetic-model",
    runtimeMode: "auto",
    interactionMode: "default",
    linkedPullRequest: null,
    titleRegeneration: null,
    branch: null,
    worktreePath: null,
    parentThreadId: null,
    relationshipToParent: null,
    runCount: 1,
    itemCount: items.length,
    pendingRequestCount: 0,
    archived: false,
    settled: false,
    settledAt: null,
    snoozed: false,
    snoozedUntil: null,
    createdAt: "2026-10-22T00:00:00.000Z",
    updatedAt: "2026-10-22T00:00:00.000Z",
  },
  recentRuns: [],
  items,
  nextPosition,
  hasMore: nextPosition !== null,
});
const readPages = (pages: ReadonlyArray<OrchestratorMcpThreadReadResult>) => {
  let index = 0;
  return () =>
    index < pages.length
      ? Effect.succeed(pages[index++]!)
      : Effect.fail(
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Fixture pages exhausted",
          }),
        );
};

it.effect.each([
  { name: "first empty page", pages: [page([], null, ThreadId.make("other-thread"))] },
  {
    name: "later timeline page",
    pages: [
      page([item({ position: 1, textTruncated: false })], 1),
      page([], null, ThreadId.make("other-thread")),
    ],
  },
  {
    name: "text continuation",
    pages: [
      page([item()]),
      page([item({ text: "suffix", textTruncated: false })], null, ThreadId.make("other-thread")),
    ],
  },
])("rejects a wrong-thread envelope on the $name", ({ pages }) =>
  Effect.gen(function* () {
    const result = yield* lastReply(readPages(pages), threadId, runId).pipe(Effect.result);
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") expect(result.failure.code).toBe("orchestration_error");
  }),
);

it.effect("accepts inherited source items inside the requested thread envelope", () =>
  Effect.gen(function* () {
    const sourceThreadId = ThreadId.make("ancestor-thread");
    const result = yield* lastReply(
      readPages([
        page([item({ visibility: "inherited", sourceThreadId })]),
        page([
          item({ visibility: "inherited", sourceThreadId, text: "suffix", textTruncated: false }),
        ]),
      ]),
      threadId,
      runId,
    );
    expect(result).toBe("prefixsuffix");
  }),
);

it.effect.each([
  { name: "missing continuation offset", pages: [page([item({ nextTextOffset: undefined })])] },
  { name: "null continuation offset", pages: [page([item({ nextTextOffset: null })])] },
  { name: "empty continuation page", pages: [page([item()]), page([])] },
  {
    name: "wrong continuation item",
    pages: [
      page([item()]),
      page([item({ itemId: TurnItemId.make("other"), text: "suffix", textTruncated: false })]),
    ],
  },
  {
    name: "wrong continuation run",
    pages: [
      page([item()]),
      page([item({ runId: RunId.make("later-run"), text: "suffix", textTruncated: false })]),
    ],
  },
  {
    name: "nonadvancing continuation",
    pages: [
      page([item()]),
      page([item({ text: "again", nextTextOffset: 6 })]),
      page([item({ text: "suffix", textTruncated: false })]),
    ],
  },
])("refuses partial final text after $name", ({ pages }) =>
  Effect.gen(function* () {
    const result = yield* lastReply(readPages(pages), threadId, runId).pipe(Effect.result);
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") expect(result.failure.code).toBe("orchestration_error");
  }),
);

it.effect("retrieves every continuation of the exact run's last reply", () =>
  Effect.gen(function* () {
    const requests: Array<Parameters<Parameters<typeof lastReply>[0]>[0]> = [];
    const read = readPages([
      page([item({ position: 1, text: "earlier", textTruncated: false })], 1),
      page([
        item({ position: 2 }),
        item({
          itemId: TurnItemId.make("later"),
          runId: RunId.make("later-run"),
          text: "unrelated",
          textTruncated: false,
        }),
      ]),
      page([item({ position: 2, text: "-middle", nextTextOffset: 13 })]),
      page([item({ position: 2, text: "-end", textTruncated: false, nextTextOffset: null })]),
    ]);
    const result = yield* lastReply(
      (input) => {
        requests.push(input);
        return read();
      },
      threadId,
      runId,
    );
    expect(result).toBe("prefix-middle-end");
    expect(requests.map((request) => request.textOffset)).toEqual([undefined, undefined, 6, 13]);
    expect(requests.slice(2).every((request) => request.itemId === "reply")).toBe(true);
  }),
);

it.effect.each([true, false])("preserves exact-run error precedence when failed is %s", (failed) =>
  Effect.gen(function* () {
    const result = yield* lastReply(
      readPages([
        page([
          item({ text: "answer", textTruncated: false }),
          item({
            itemId: TurnItemId.make("error"),
            type: "error",
            text: "failure",
            textTruncated: false,
          }),
          item({
            itemId: TurnItemId.make("later-error"),
            runId: RunId.make("later-run"),
            type: "error",
            text: "unrelated",
            textTruncated: false,
          }),
        ]),
      ]),
      threadId,
      runId,
      failed,
    );
    expect(result).toBe(failed ? "failure" : "answer");
  }),
);

it.effect.each([
  { name: "missing timeline cursor", pages: [{ ...page([item()]), hasMore: true }] },
  {
    name: "nonadvancing timeline cursor",
    pages: [page([item({ position: 1 })], 1), page([item({ position: 1 })], 1)],
  },
  {
    name: "skipped text offset",
    pages: [
      page([item({ nextTextOffset: 9 })]),
      page([item({ text: "end", textTruncated: false })]),
    ],
  },
  {
    name: "empty final chunk",
    pages: [page([item()]), page([item({ text: "", textTruncated: false })])],
  },
  {
    name: "missing final text",
    pages: [page([item()]), page([item({ text: null, textTruncated: false })])],
  },
])("rejects $name without publishing a partial result", ({ pages }) =>
  Effect.gen(function* () {
    const result = yield* lastReply(readPages(pages), threadId, runId).pipe(Effect.result);
    expect(result._tag).toBe("Failure");
  }),
);

it.effect("uses UTF-16 offsets when a reply contains a supplementary character", () =>
  Effect.gen(function* () {
    const result = yield* lastReply(
      readPages([
        page([item({ text: "🦊", nextTextOffset: 2 })]),
        page([item({ text: " done", textTruncated: false })]),
      ]),
      threadId,
      runId,
    );
    expect(result).toBe("🦊 done");
  }),
);

const laterRunId = RunId.make("later-run");
type Read = Parameters<Parameters<typeof lastReply>[0]>[0];
type Entry = Partial<Pick<OrchestratorMcpThreadTimelineItem, "type" | "runId" | "visibility">> & {
  readonly text?: string;
  readonly id?: string;
};

/**
 * A linked thread that pages the way a server does: both cursors, positions
 * counting every item, and a response that has room for `room` full-size items
 * or a whole page of clipped ones. An older peer refuses `beforePosition`.
 */
const servedThread = (options: {
  readonly entries: ReadonlyArray<Entry>;
  readonly older?: boolean;
  readonly room?: number;
  /** Runs before a read is served; the entries it returns replace the thread's. */
  readonly change?: (
    timelineReads: number,
    entries: ReadonlyArray<Entry>,
  ) => ReadonlyArray<Entry> | undefined;
}) => {
  const reads: Array<Read> = [];
  let named = 0;
  // An item keeps its id when others move it.
  const name = (unnamed: ReadonlyArray<Entry>) =>
    unnamed.map((entry) => (entry.id === undefined ? { ...entry, id: `item:${named++}` } : entry));
  let entries = name([{ type: "user_message", text: "The task" }, ...options.entries]);
  const rows = (maxChars: number, offset: number) =>
    entries.map((entry, position) => {
      const text = entry.text ?? "Working";
      // Like the server, never split a character.
      let end = Math.min(text.length, offset + maxChars);
      const unit = text.charCodeAt(end - 1);
      if (end < text.length && unit >= 0xd800 && unit <= 0xdbff) end += 1;
      return item({
        position,
        itemId: TurnItemId.make(entry.id!),
        type: entry.type ?? "assistant_message",
        runId: entry.runId ?? runId,
        visibility: entry.visibility ?? "local",
        text: text.slice(offset, end),
        textTruncated: end < text.length,
        nextTextOffset: end < text.length ? end : undefined,
      });
    });
  const read = (input: Read) => {
    if (options.older === true && input.beforePosition !== undefined)
      return Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Invalid parameters for tool 't3_thread_read': Unknown argument "beforePosition". Accepted arguments: afterPosition, limit.`,
        }),
      );
    const changed = options.change?.(
      reads.filter((earlier) => earlier.itemId === undefined).length,
      entries,
    );
    if (changed !== undefined) entries = name(changed);
    reads.push(input);
    const maxChars = input.maxCharsPerItem ?? 20_000;
    const all = rows(maxChars, input.textOffset ?? 0);
    const envelope = page([]);
    const answer = (
      items: typeof all,
      more: Pick<OrchestratorMcpThreadReadResult, "hasMore" | "earlierPosition">,
    ): OrchestratorMcpThreadReadResult => ({
      ...envelope,
      thread: { ...envelope.thread, itemCount: entries.length },
      items,
      nextPosition: items.at(-1)?.position ?? null,
      ...more,
    });
    if (input.itemId !== undefined)
      return Effect.succeed(
        answer(
          all.filter((row) => row.itemId === input.itemId),
          { hasMore: false },
        ),
      );
    const visible = all.filter(
      (row) =>
        input.view === "activity" ||
        row.type === "assistant_message" ||
        row.type === "user_message",
    );
    const room = Math.min(input.limit ?? 10, maxChars === 1 ? 100 : (options.room ?? 100));
    if (input.beforePosition === undefined) {
      const matching = visible.filter((row) => row.position > (input.afterPosition ?? -1));
      return Effect.succeed(answer(matching.slice(0, room), { hasMore: matching.length > room }));
    }
    const before = input.beforePosition;
    const matching = visible.filter((row) => row.position < before);
    const items = matching.slice(-room);
    return Effect.succeed(
      answer(items, {
        hasMore: visible.some((row) => row.position >= before),
        ...(matching.length > room ? { earlierPosition: items[0]!.position } : {}),
      }),
    );
  };
  return { read, reads };
};
const work = (count: number, entry: Entry = {}): ReadonlyArray<Entry> =>
  Array.from({ length: count }, () => entry);

it.effect("finds a long thread's final answer in one read, not one per page", () =>
  Effect.gen(function* () {
    const served = servedThread({
      // The last page is too big for one response, which used to mean reading every page.
      entries: [...work(3_350), { text: "The answer." }],
      room: 30,
    });
    expect(yield* lastReply(served.read, threadId, runId, false, true)).toBe("The answer.");
    expect(served.reads).toHaveLength(1);
    expect(served.reads[0]).toMatchObject({ view: "messages", limit: 100, runLimit: 50 });
  }),
);

it.effect("pages back only as far as the answer when later runs follow it", () =>
  Effect.gen(function* () {
    const served = servedThread({
      entries: [
        ...work(3_000),
        { text: "The whole answer.", id: "answer" },
        ...work(150, { runId: laterRunId }),
      ],
      room: 30,
    });
    expect(yield* lastReply(served.read, threadId, runId, false, true)).toBe("The whole answer.");
    const pages = served.reads.filter((read) => read.itemId === undefined);
    expect(pages.map((read) => read.maxCharsPerItem)).toEqual([20_000, 1, 1]);
    expect(served.reads.slice(pages.length)).toMatchObject([{ itemId: "answer", textOffset: 1 }]);
  }),
);

const own = (text: string): Entry => ({ text });
const failure = (text: string, entry: Entry = {}): Entry => ({ type: "error", text, ...entry });
const tool: Entry = { type: "command_execution", text: "output" };
it.effect.each([
  { name: "a completed run", entries: [...work(250), own("Done.")], expected: "Done." },
  {
    name: "a run whose items interleave with a later run's",
    entries: [
      ...work(150),
      ...work(120, { runId: laterRunId }),
      own("Late answer."),
      ...work(120, { runId: laterRunId }),
      failure("Not this run", { runId: laterRunId }),
    ],
    expected: "Late answer.",
  },
  {
    name: "a run that gave no reply",
    entries: [...work(260, { runId: laterRunId })],
    expected: undefined,
  },
  {
    name: "an answer longer than one read",
    entries: [
      ...work(20),
      own(`🦊${"long ".repeat(9_000)}end`),
      ...work(210, { runId: laterRunId }),
    ],
    expected: `🦊${"long ".repeat(9_000)}end`,
  },
  {
    name: "an inherited answer",
    entries: [
      { text: "Inherited.", visibility: "inherited" as const },
      ...work(130, { runId: laterRunId }),
    ],
    expected: "Inherited.",
  },
  {
    name: "a failed run's last error",
    failed: true,
    entries: [failure("First error"), ...work(130), failure("Last error"), ...work(5)],
    expected: "Last error",
  },
  {
    name: "a failed run's early error under many later replies",
    failed: true,
    entries: [failure("The cause"), ...work(350), own("A later reply")],
    expected: "The cause",
  },
  {
    name: "a failed run without an error of its own",
    failed: true,
    entries: [
      ...work(150),
      own("Got this far."),
      ...work(150, tool),
      failure("Not this run", { runId: laterRunId }),
    ],
    expected: "Got this far.",
  },
])("gives $name the same result newest first as from an older peer", (scenario) =>
  Effect.gen(function* () {
    const { entries, expected } = scenario;
    const failed = scenario.failed ?? false;
    for (const probeSuccess of failed ? [false] : [false, true]) {
      const current = servedThread({ entries, room: 40 });
      const older = servedThread({ entries, room: 40, older: true });
      const ask = (served: typeof current) =>
        lastReply(served.read, threadId, runId, failed, probeSuccess);
      expect(yield* ask(older)).toBe(expected);
      expect(yield* ask(current)).toBe(expected);
      expect(older.reads.every((read) => read.beforePosition === undefined)).toBe(true);
      expect(current.reads.every((read) => read.afterPosition === undefined)).toBe(true);
    }
  }),
);

it.effect.each([
  {
    name: "gained items before the answer",
    change: (timelineReads: number, entries: ReadonlyArray<Entry>) =>
      timelineReads === 1
        ? [...entries.slice(0, 10), ...work(3, { runId: laterRunId }), ...entries.slice(10)]
        : undefined,
    restarts: 2,
    forward: false,
  },
  {
    name: "lost its newest items",
    change: (timelineReads: number, entries: ReadonlyArray<Entry>) =>
      timelineReads === 1 ? entries.slice(0, 152) : undefined,
    restarts: 2,
    forward: false,
  },
  {
    name: "gained newer items",
    change: (timelineReads: number, entries: ReadonlyArray<Entry>) =>
      timelineReads === 1 ? [...entries, ...work(40, { runId: laterRunId })] : undefined,
    restarts: 1,
    forward: false,
  },
  {
    name: "keeps shifting before the answer",
    change: (timelineReads: number, entries: ReadonlyArray<Entry>) =>
      timelineReads === 1 || timelineReads === 3
        ? [...entries.slice(0, 10), ...work(3, { runId: laterRunId }), ...entries.slice(10)]
        : undefined,
    restarts: 2,
    forward: true,
  },
])("keeps the right answer when the thread $name between reads", ({ change, restarts, forward }) =>
  Effect.gen(function* () {
    // The answer is the first item past the newest page.
    const served = servedThread({
      entries: [...work(150), own("The answer."), ...work(100, { runId: laterRunId })],
      change,
    });
    expect(yield* lastReply(served.read, threadId, runId, false, true)).toBe("The answer.");
    expect(
      served.reads.filter((read) => read.beforePosition === Number.MAX_SAFE_INTEGER),
    ).toHaveLength(restarts);
    expect(served.reads.some((read) => read.afterPosition !== undefined)).toBe(forward);
  }),
);

it.effect.each([
  { name: "a completed task", status: "completed" as const, reads: 1 },
  { name: "an interrupted task", status: "interrupted" as const, reads: 1 },
  { name: "a failed task with its error last", status: "failed" as const, reads: 1 },
  { name: "a task followed by later runs", status: "completed" as const, later: 120, reads: 3 },
])("collects $name from a linked server newest first", ({ status, later = 0, reads: expected }) =>
  Effect.gen(function* () {
    const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const { thread, a } = yield* setupDelegation();
        const delegated = yield* delegateToBox(a);
        const history = (count: number, historyRunId: RunId, prefix: string) =>
          Array.from({ length: count }, (_, index) => ({
            id: TurnItemId.make(`${prefix}:${index}`),
            runId: historyRunId,
            text: "earlier work ".repeat(200),
            type: "assistant_message" as const,
          }));
        yield* Ref.set(thread.timeline, [
          ...history(300, boxRunId, "before"),
          {
            id: TurnItemId.make("final"),
            runId: boxRunId,
            text: "The final word.",
            type: status === "failed" ? "error" : "assistant_message",
          },
          ...history(later, boxLaterRunId, "later"),
        ]);
        yield* Ref.set(thread.pageSize, 100);
        yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
        yield* Ref.set(thread.status, status);
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status,
          result:
            "Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\nThe final word.",
        });
        const pages = reads.filter((read) => read.limit === 100);
        expect(pages.every((read) => read.beforePosition !== undefined)).toBe(true);
        expect(pages).toHaveLength(expected);
      }),
    ).pipe(
      Effect.provide(NodeHttpServer.layerTest),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  }),
);
