// oxlint-disable effecttsgo/node-builtin-import -- reads, truncates and lists the log files the logger wrote, synchronously
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ThreadId } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { RotatingFileSinkError } from "@t3tools/shared/logging";
import * as CodexProtocol from "effect-codex-app-server/protocol";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { makeEventNdjsonLogStore } from "./EventNdjsonLogger.ts";
const decodeRecord = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ id: Schema.Number })),
);
const decodeUnknownJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

function ownedLogPath(basePath: string, segment: string): string {
  const basename = NodePath.basename(basePath);
  const extension = NodePath.extname(basename);
  const stem = extension.length > 0 ? basename.slice(0, -extension.length) : basename;
  return NodePath.join(NodePath.dirname(basePath), `${stem}.${segment}.log`);
}

function parseLogLine(line: string) {
  const match = /^\[([^\]]+)\] ([A-Z]+): (.+)$/.exec(line);
  assert.notEqual(match, null);
  if (!match) {
    throw new Error(`invalid log line: ${line}`);
  }
  const observedAt = match[1];
  const stream = match[2];
  const payload = match[3];
  if (!observedAt || !stream || payload === undefined) {
    throw new Error(`invalid log line: ${line}`);
  }
  return {
    observedAt,
    stream,
    payload,
  };
}

it.layer(NodeServices.layer)("EventNdjsonLogger", (it) => {
  it.effect("keeps shared store views non-owning when one adapter closes", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
        const native = store.logger("native");
        const canonical = store.logger("canonical");
        const threadId = ThreadId.make("thread-shared-close");

        yield* native.write({ id: "before-close" }, threadId);
        yield* native.close();
        yield* canonical.write({ type: "item.completed", id: "after-close" }, threadId);
        yield* store.close();

        const lines = NodeFS.readFileSync(ownedLogPath(basePath, "thread-shared-close"), "utf8")
          .trim()
          .split("\n")
          .map(parseLogLine);

        assert.deepEqual(
          lines.map(({ stream, payload }) => ({ stream, payload })),
          [
            { stream: "NTIVE", payload: '{"id":"before-close"}' },
            {
              stream: "CANON",
              payload: '{"type":"item.completed","id":"after-close"}',
            },
          ],
        );
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("keeps accepting a bounded burst in order while a threshold append is stalled", () => {
    const warnings: Array<unknown> = [];
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const basePath = NodePath.join(yield* fs.makeTempDirectoryScoped(), "events.log");
      const entered = yield* Latch.make();
      const resume = yield* Latch.make();
      const store = yield* makeEventNdjsonLogStore(basePath).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFile: (path, data, options) =>
            entered.open.pipe(
              Effect.andThen(resume.await),
              Effect.andThen(fs.writeFile(path, data, options)),
            ),
        }),
      );
      yield* Effect.addFinalizer(() => resume.open.pipe(Effect.andThen(store.close())));
      const native = store.logger("native");
      const canonical = store.logger("canonical");
      const thread = ThreadId.make("shared");
      const other = ThreadId.make("other");
      const body = "x".repeat(32 * 1024);
      const fork = Effect.forkChild({ startImmediately: true });

      // The first 32 records trigger the 1 MiB flush. Small records then fill the waiting batch.
      for (let id = 0; id < 31; id++) yield* native.write({ id, body }, thread);
      const trigger = yield* native.write({ id: 31, body }, thread).pipe(fork);
      yield* entered.await;
      const concurrent = yield* canonical.write({ id: 0 }, other).pipe(fork);
      assert.isDefined(concurrent.pollUnsafe(), "another thread waited for the blocked append");
      assert.isDefined(trigger.pollUnsafe(), "the threshold write waited for its own append");

      const expectedIds = Array.from({ length: 32 + 1024 - 1 }, (_, id) => id);
      for (let id = 32; id < expectedIds.length + 8; id++) yield* canonical.write({ id }, thread);
      const closing = yield* store.close().pipe(fork);
      assert.isUndefined(closing.pollUnsafe());
      yield* native.write({ id: "after-close" }, thread);
      yield* resume.open;
      yield* Fiber.join(closing);

      const ids = (segment: ThreadId) =>
        NodeFS.readFileSync(ownedLogPath(basePath, segment), "utf8")
          .trim()
          .split("\n")
          .map((line) => decodeRecord(parseLogLine(line).payload).id);
      assert.deepEqual(warnings, [["provider event log buffer full", { droppedRecords: 8 }]]);
      assert.deepEqual(ids(other), [0]);
      assert.deepEqual(ids(thread), expectedIds);
    }).pipe(Effect.provide(Logger.layer([Logger.make(({ message }) => warnings.push(message))])));
  });

  it.effect("flushes a small batch on the default timer", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const basePath = NodePath.join(yield* fs.makeTempDirectoryScoped(), "events.log");
      const appended = yield* Latch.make();
      const store = yield* makeEventNdjsonLogStore(basePath).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFile: (path, data, options) =>
            fs.writeFile(path, data, options).pipe(Effect.tap(() => appended.open)),
        }),
      );
      yield* Effect.addFinalizer(() => store.close());
      yield* store.logger("native").write({ id: 1 }, ThreadId.make("timer"));
      yield* TestClock.adjust("1 second");
      yield* appended.await;
      const contents = yield* fs.readFileString(ownedLogPath(basePath, "timer"));
      assert.equal(parseLogLine(contents.trim()).payload, '{"id":1}');
    }),
  );

  it.effect("summarizes large histories without reading their items", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");
      const turns = Array.from({ length: 10_000 });
      Object.defineProperty(turns, 0, {
        get: () => {
          throw new Error("history must not be serialized");
        },
      });

      try {
        const store = yield* makeEventNdjsonLogStore(basePath);
        yield* store.logger("native").write(
          {
            provider: "codex",
            event: {
              direction: "incoming",
              stage: "decoded",
              payload: { id: 42, result: { thread: { id: "native-thread", turns } } },
            },
          },
          ThreadId.make("large-history"),
        );
        yield* store.close();

        const contents = NodeFS.readFileSync(ownedLogPath(basePath, "large-history"), "utf8");
        assert.isBelow(Buffer.byteLength(contents), 2_048);
        const record = decodeUnknownJson(parseLogLine(contents.trim()).payload);
        assert.nestedPropertyVal(record, "event.payload.id", 42);
        assert.nestedPropertyVal(record, "event.payload.result.thread.id", "native-thread");
        assert.nestedPropertyVal(record, "event.payload.result.thread.turns.itemCount", 10_000);
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("bounds oversized records while retaining failure details", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");

      try {
        const store = yield* makeEventNdjsonLogStore(basePath);
        const logger = store.logger("native");
        const threadId = ThreadId.make("large-error");
        const failure = {
          method: "error",
          params: {
            threadId: "native-thread",
            turnId: "native-turn",
            error: { message: "The provider is unavailable.", code: "overloaded" },
            output: "x".repeat(128 * 1_024),
          },
        };
        yield* logger.write(failure, threadId);
        yield* logger.write({ id: "escaped", output: "\u0000".repeat(20_000) }, threadId);
        yield* store.close();

        const contents = NodeFS.readFileSync(ownedLogPath(basePath, "large-error"), "utf8");
        const records = contents
          .trim()
          .split("\n")
          .map((line) => decodeUnknownJson(parseLogLine(line).payload));
        assert.isBelow(Buffer.byteLength(contents), 64 * 1_024);
        assert.equal(records.length, 2);
        assert.nestedPropertyVal(records[0], "params.threadId", "native-thread");
        assert.nestedPropertyVal(records[0], "params.turnId", "native-turn");
        assert.nestedPropertyVal(
          records[0],
          "params.error.message",
          "The provider is unavailable.",
        );
        assert.nestedPropertyVal(records[0], "params.error.code", "overloaded");
        assert.propertyVal(records[1], "id", "escaped");
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("rotates per-thread files when max size is exceeded", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"));
      const basePath = NodePath.join(tempDir, "provider-native.ndjson");

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, {
          maxBytes: 120,
          maxFiles: 2,
          batchWindowMs: 0,
        });
        const native = store.logger("native");
        const canonical = store.logger("canonical");

        for (let index = 0; index < 10; index += 1) {
          const logger = index % 2 === 0 ? native : canonical;
          yield* logger.write(
            {
              type: "session.started",
              threadId: "provider-thread-rotate",
              id: `evt-${index}`,
              payload: "x".repeat(40),
            },
            ThreadId.make("thread-rotate"),
          );
        }
        yield* store.close();

        const fileStem = NodePath.basename(ownedLogPath(basePath, "thread-rotate"));
        const matchingFiles = NodeFS.readdirSync(tempDir)
          .filter((entry) => entry === fileStem || entry.startsWith(`${fileStem}.`))
          .toSorted();

        assert.equal(
          matchingFiles.some((entry) => entry === `${fileStem}.1`),
          true,
        );
        assert.equal(
          matchingFiles.some((entry) => entry === fileStem || entry === `${fileStem}.2`),
          true,
        );
        assert.equal(
          matchingFiles.some((entry) => entry === `${fileStem}.3`),
          false,
        );
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("retires a thread log once a retention interval passes without writes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const tempDir = yield* Effect.acquireRelease(
          Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-"))),
          (directory) =>
            Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
        );
        const basePath = NodePath.join(tempDir, "events.log");
        const finishedPath = ownedLogPath(basePath, "finished");
        const activePath = ownedLogPath(basePath, "active");
        const maxTotalBytes = 1_024;
        const finishedRemoved = yield* Deferred.make<void>();
        const remove = NodeFS.promises.rm;
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi.spyOn(NodeFS.promises, "rm").mockImplementation(async (filePath, options) => {
              await remove(filePath, options);
              if (filePath === finishedPath) Deferred.doneUnsafe(finishedRemoved, Effect.void);
            }),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        const store = yield* Effect.acquireRelease(
          makeEventNdjsonLogStore(basePath, { batchWindowMs: 0, maxTotalBytes }),
          (store) => store.close(),
        );
        const logger = store.logger("native");

        yield* logger.write({ id: "finished-first" }, ThreadId.make("finished"));
        yield* TestClock.adjust("4 minutes");
        yield* logger.write({ id: "active-first" }, ThreadId.make("active"));
        assert.equal(NodeFS.existsSync(finishedPath), true);
        NodeFS.truncateSync(finishedPath, maxTotalBytes + 1);
        const finishedMtimeSeconds = NodeFS.statSync(activePath).mtimeMs / 1_000 - 1;
        NodeFS.utimesSync(finishedPath, finishedMtimeSeconds, finishedMtimeSeconds);

        yield* TestClock.adjust("1 minute");
        yield* logger.write({ id: "active-second" }, ThreadId.make("active"));
        yield* Deferred.await(finishedRemoved);
        assert.equal(NodeFS.existsSync(finishedPath), false);
        assert.equal(NodeFS.existsSync(activePath), true);

        yield* logger.write({ id: "finished-again" }, ThreadId.make("finished"));
        yield* store.close();
        assert.deepEqual(
          NodeFS.readFileSync(finishedPath, "utf8")
            .trim()
            .split("\n")
            .map((line) => parseLogLine(line).payload),
          ['{"id":"finished-again"}'],
        );
      }),
    ),
  );

  it.effect("attributes batches that were written before a later chunk fails", () =>
    Effect.gen(function* () {
      const records: ReadonlyArray<PendingRecord> = [
        {
          stream: "native",
          threadSegment: "thread",
          line: "first",
          bytes: 5,
        },
        {
          stream: "canonical",
          threadSegment: "thread",
          line: "second",
          bytes: 6,
        },
      ];
      const attributed: Array<PendingRecord> = [];
      let writes = 0;

      const result = yield* writeBatchedMessages(
        {
          write: () => {
            writes += 1;
            return writes === 2
              ? Effect.fail(
                  new RotatingFileSinkError({
                    operation: "write",
                    filePath: "test.log",
                    cause: "simulated disk exhaustion",
                  }),
                )
              : Effect.void;
          },
        },
        records,
        5,
        (written) => attributed.push(...written),
      ).pipe(Effect.result);
      assert.equal(result._tag, "Failure");
      assert.deepEqual(attributed, [records[0]]);
    }),
  );

  it.effect.each([0, 1_000])(
    "writes B and sends a Codex request before releasing held disk A (batch %i)",
    (batchWindowMs) =>
      Effect.scoped(
        Effect.gen(function* () {
          const tempDir = yield* Effect.acquireRelease(
            Effect.sync(() =>
              NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-log-")),
            ),
            (directory) =>
              Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
          );
          const basePath = NodePath.join(tempDir, "events.log");
          const fs = yield* FileSystem.FileSystem;
          const started = yield* Deferred.make<void>();
          const secondWritten = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const store = yield* Effect.acquireRelease(
            makeEventNdjsonLogStore(basePath, { batchWindowMs, maxBufferedRecords: 2 }).pipe(
              Effect.provideService(FileSystem.FileSystem, {
                ...fs,
                writeFile: (filePath, content, options) =>
                  Effect.gen(function* () {
                    if (filePath === ownedLogPath(basePath, "held")) {
                      yield* Deferred.succeed(started, undefined);
                      yield* Deferred.await(release);
                    }
                    yield* fs.writeFile(filePath, content, options);
                    if (filePath === ownedLogPath(basePath, "free")) {
                      yield* Deferred.succeed(secondWritten, undefined);
                    }
                  }),
              }),
            ),
            (store) => store.close(),
          );
          yield* Effect.gen(function* () {
            const first = yield* store
              .logger("native")
              .write({ id: "first" }, ThreadId.make("held"))
              .pipe(Effect.forkScoped({ startImmediately: true }));
            if (batchWindowMs > 0) yield* TestClock.adjust(batchWindowMs);
            yield* Deferred.await(started);

            const second = store.logger("canonical");
            const secondWrite = yield* second
              .write({ id: "second", type: "item.completed" }, ThreadId.make("free"))
              .pipe(Effect.forkScoped({ startImmediately: true }));
            if (batchWindowMs > 0) yield* TestClock.adjust(batchWindowMs);
            yield* Deferred.await(secondWritten);
            yield* Fiber.join(secondWrite);
            assert.include(NodeFS.readFileSync(ownedLogPath(basePath, "free"), "utf8"), '"second"');

            const input = yield* Queue.unbounded<Uint8Array>();
            const output = yield* Queue.unbounded<string>();
            const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
              stdio: Stdio.make({
                args: Effect.succeed([]),
                stdin: Stream.fromQueue(input),
                stdout: () =>
                  Sink.forEach((chunk: string | Uint8Array) =>
                    Queue.offer(
                      output,
                      typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
                    ),
                  ),
                stderr: () => Sink.drain,
              }),
              logOutgoing: true,
              logger: (event) =>
                store.logger("native").write({ provider: "codex", event }, ThreadId.make("free")),
            });
            const request = yield* transport
              .request("thread/read", { threadId: "synthetic-B" })
              .pipe(Effect.forkScoped);
            assert.deepEqual(decodeUnknownJson(yield* Queue.take(output)), {
              id: 1,
              method: "thread/read",
              params: { threadId: "synthetic-B" },
            });
            assert.equal(yield* Deferred.isDone(release), false);
            yield* Queue.offer(input, new TextEncoder().encode('{"id":1,"result":{"ok":true}}\n'));
            assert.deepEqual(yield* Fiber.join(request), { ok: true });

            const closed = yield* Deferred.make<void>();
            const close = yield* store
              .close()
              .pipe(
                Effect.andThen(Deferred.succeed(closed, undefined)),
                Effect.forkScoped({ startImmediately: true }),
              );
            assert.equal(yield* Deferred.isDone(closed), false);
            const heartbeat = yield* Deferred.make<void>();
            yield* Effect.forkScoped(Deferred.succeed(heartbeat, undefined));
            yield* Deferred.await(heartbeat);
            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(first);
            yield* Fiber.join(close);
            assert.include(
              NodeFS.readFileSync(ownedLogPath(basePath, "held"), "utf8"),
              '{"id":"first"}',
            );
          }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
        }),
      ),
  );
});
