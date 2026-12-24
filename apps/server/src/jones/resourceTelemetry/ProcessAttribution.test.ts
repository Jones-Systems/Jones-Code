import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as NodeOS from "node:os";
import * as AgentScope from "@t3tools/shared/AgentScope";
import { makeTraceSink, type EffectTraceRecord } from "@t3tools/shared/observability";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as Config from "../../config.ts";
import * as HostResources from "../../resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../../resourceTelemetry/NativeTelemetryClient.ts";
import * as CgroupMemory from "./CgroupMemory.ts";
import * as ProcessAttribution from "./ProcessAttribution.ts";
import * as SlowSpanLog from "./SlowSpanLog.ts";

const makeScope = Effect.acquireRelease(Scope.make(), (scope) => Scope.close(scope, Exit.void));

describe("ProcessAttribution", () => {
  it.effect("keeps the newest scoped owner when an older registration closes", () =>
    Effect.gen(function* () {
      const attribution = yield* ProcessAttribution.make();
      const firstScope = yield* makeScope;
      const secondScope = yield* makeScope;

      yield* attribution
        .registerProviderRoot({ pid: 42, threadId: "thread-1", provider: "codex" })
        .pipe(Effect.provideService(Scope.Scope, firstScope));
      const beforeReplacement = yield* attribution.snapshot;
      yield* attribution
        .registerProviderRoot({ pid: 42, threadId: "thread-2", provider: "codex" })
        .pipe(Effect.provideService(Scope.Scope, secondScope));

      yield* Scope.close(firstScope, Exit.void);
      expect((yield* attribution.snapshot).get(42)?.owner.threadId).toBe("thread-2");

      yield* Scope.close(secondScope, Exit.void);
      expect((yield* attribution.snapshot).has(42)).toBe(false);
      expect(beforeReplacement.get(42)).toEqual({
        pid: 42,
        category: "provider-root",
        owner: { kind: "provider", threadId: "thread-1", provider: "codex" },
        registeredAtMs: expect.any(Number),
      });
    }),
  );

  it.effect("releases the registered PID even when the caller reuses the input", () =>
    Effect.gen(function* () {
      const attribution = yield* ProcessAttribution.make();
      const input = { pid: 42, threadId: "thread-1", provider: "codex" };
      const first = yield* makeScope;
      yield* attribution
        .registerProviderRoot(input)
        .pipe(Effect.provideService(Scope.Scope, first));
      input.pid = 43;
      yield* attribution.registerProviderRoot(input);
      yield* Scope.close(first, Exit.void);
      expect([...(yield* attribution.snapshot).keys()]).toEqual([43]);
    }),
  );

  it.effect("keeps exact-client launcher evidence distinct and fences delayed finalizers", () =>
    Effect.gen(function* () {
      const owner = yield* ProcessAttribution.make();
      const client = {};
      const first = yield* makeScope;
      const second = yield* makeScope;
      const identity = {
        platform: "linux" as const,
        bootId: "boot",
        pidNamespace: "pid:[1]",
        pid: 42,
        startTime: "1",
        startTimeUnit: "linux-clock-ticks-since-boot" as const,
        executableIdentity: "1:2:3:4",
        build: "unknown" as const,
      };
      const bind = owner.bindLauncher(client, identity);
      yield* bind.pipe(Effect.provideService(Scope.Scope, first));
      yield* owner.bindLauncher(client, null).pipe(Effect.provideService(Scope.Scope, first));
      expect(yield* owner.launcherFor(client)).toBeNull();
      yield* bind.pipe(Effect.provideService(Scope.Scope, second));
      yield* Scope.close(first, Exit.void);
      expect(yield* owner.launcherFor(client)).toEqual(identity);
      expect(yield* owner.launcherFor({})).toBeNull();
      yield* Scope.close(second, Exit.void);
      expect(yield* owner.launcherFor(client)).toBeNull();
    }),
  );
});

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

const service = "/sys/fs/cgroup/hostdev.slice/host-tooling-t3.service";
const slice = "/sys/fs/cgroup/hostdev.slice";

// A system service left at `memory.max max` under a slice capped at 48 GiB.
const hostdev: Record<string, string> = {
  [`${service}/memory.max`]: "max\n",
  [`${service}/memory.current`]: `${2 * GiB}\n`,
  [`${service}/memory.stat`]: `anon ${GiB}\ninactive_file ${512 * MiB}\n`,
  [`${slice}/memory.max`]: `${48 * GiB}\n`,
  [`${slice}/memory.current`]: `${40 * GiB}\n`,
  [`${slice}/memory.stat`]: `anon ${36 * GiB}\ninactive_file ${4 * GiB}\n`,
};
// A 64 GiB host with 40 GiB available, so any cgroup limit below that shows through.
const host64 = { totalMemoryBytes: 64 * GiB, availableMemoryBytes: 40 * GiB };

const bound = (files: Record<string, string>, cgroup = service) =>
  CgroupMemory.boundByCgroupMemory((path) => Effect.succeed(files[path] ?? ""), cgroup, host64);

describe("CgroupMemory", () => {
  it("lists the server's cgroup and its ancestors below the cgroup root", () => {
    assert.deepStrictEqual(CgroupMemory.memoryCgroupChain(service), [service, slice]);
    assert.deepStrictEqual(CgroupMemory.memoryCgroupChain("/sys/fs/cgroup"), ["/sys/fs/cgroup"]);
    assert.deepStrictEqual(CgroupMemory.memoryCgroupChain("/sys/fs/cgroupx/a"), []);
  });

  it("credits only clean, droppable page cache as reclaimable", () => {
    // Without a file count, inactive_file is all there is to go on.
    assert.strictEqual(CgroupMemory.reclaimableFileBytes(`inactive_file ${GiB}\n`), GiB);
    // 8 of 10 GiB of file pages are tmpfs, so only 2 GiB of the 6 GiB inactive can be dropped.
    assert.strictEqual(
      CgroupMemory.reclaimableFileBytes(
        `file ${10 * GiB}\nshmem ${8 * GiB}\ninactive_file ${6 * GiB}\n`,
      ),
      2 * GiB,
    );
    // Dirty and writeback pages must reach disk before they can be dropped.
    assert.strictEqual(
      CgroupMemory.reclaimableFileBytes(
        `file ${4 * GiB}\ninactive_file ${3 * GiB}\nfile_dirty ${GiB}\nfile_writeback ${512 * MiB}\n`,
      ),
      1.5 * GiB,
    );
    assert.strictEqual(
      CgroupMemory.reclaimableFileBytes(`inactive_file ${MiB}\nfile_dirty ${GiB}\n`),
      0,
    );
    assert.strictEqual(CgroupMemory.reclaimableFileBytes(""), 0);
  });

  it.effect("reports a capped parent slice's memory for an uncapped service", () =>
    Effect.gen(function* () {
      // 40 GiB charged to the slice, 4 GiB of it reclaimable page cache.
      assert.deepStrictEqual(yield* bound(hostdev), {
        totalMemoryBytes: 48 * GiB,
        availableMemoryBytes: 12 * GiB,
      });
    }),
  );

  it.effect("takes the tightest total and headroom across capped ancestors", () =>
    Effect.gen(function* () {
      // The service's own cap is the smaller total, the busier slice the smaller headroom.
      assert.deepStrictEqual(
        yield* bound({
          ...hostdev,
          [`${service}/memory.max`]: `${40 * GiB}\n`,
          [`${service}/memory.current`]: `${10 * GiB}\n`,
          [`${slice}/memory.current`]: `${44 * GiB}\n`,
          [`${slice}/memory.stat`]: `inactive_file ${2 * GiB}\n`,
        }),
        { totalMemoryBytes: 40 * GiB, availableMemoryBytes: 6 * GiB },
      );
    }),
  );

  it.effect("does not count tmpfs, dirty or writeback pages as available", () =>
    Effect.gen(function* () {
      const bounds = yield* bound({
        ...hostdev,
        [`${slice}/memory.stat`]:
          `anon ${30 * GiB}\nfile ${10 * GiB}\nshmem ${8 * GiB}\ninactive_file ${6 * GiB}\n` +
          `file_dirty ${512 * MiB}\nfile_writeback ${512 * MiB}\n`,
      });
      // min(6, 10 - 8) - 0.5 - 0.5 = 1 GiB reclaimable of the 40 GiB charged.
      assert.strictEqual(bounds.availableMemoryBytes, 9 * GiB);
    }),
  );

  it.effect("reports no available memory when usage exceeds memory.max", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* bound({
          ...hostdev,
          [`${slice}/memory.current`]: `${50 * GiB}\n`,
          [`${slice}/memory.stat`]: `inactive_file ${GiB}\n`,
        }),
        { totalMemoryBytes: 48 * GiB, availableMemoryBytes: 0 },
      );
    }),
  );

  it.effect("skips a capped cgroup without a usage reading", () =>
    Effect.gen(function* () {
      const { [`${slice}/memory.current`]: _usage, ...files } = hostdev;
      assert.deepStrictEqual(yield* bound(files), host64);
    }),
  );

  it.effect("reads a container's own memory.max at the cgroup root", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* bound(
          {
            "/sys/fs/cgroup/memory.max": `${16 * GiB}\n`,
            "/sys/fs/cgroup/memory.current": `${6 * GiB}\n`,
          },
          "/sys/fs/cgroup",
        ),
        { totalMemoryBytes: 16 * GiB, availableMemoryBytes: 10 * GiB },
      );
    }),
  );
});

// Limits stay below any real host's RAM, since NodeOS.totalmem() reads the machine running tests.
const smallHostdev = {
  "/proc/self/cgroup": ["0::/hostdev.slice/host-tooling-t3.service\n"],
  "/proc/meminfo": [`MemTotal: ${64 * 1024 * 1024} kB\nMemAvailable: ${400 * 1024} kB\n`],
  [`${service}/memory.max`]: ["max\n"],
  [`${service}/memory.current`]: [`${64 * MiB}\n`],
  [`${slice}/memory.max`]: [`${256 * MiB}\n`],
  [`${slice}/memory.current`]: [`${192 * MiB}\n`],
  [`${slice}/memory.stat`]: [`anon ${160 * MiB}\ninactive_file ${32 * MiB}\n`],
};

const linuxHost = (files: Record<string, ReadonlyArray<string>>) =>
  HostResources.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        FileSystem.layerNoop({
          readFileString: (path) => {
            const value = files[path]?.[0];
            return value === undefined
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "readFileString",
                    pathOrDescriptor: path,
                  }),
                )
              : Effect.succeed(value);
          },
        }),
        Layer.succeed(HostProcess.Platform, "linux"),
        NativeTelemetryClient.layerTest(),
        Config.layerTest(process.cwd(), { prefix: "cgroup-memory-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("HostResources spawned on linux")),
        ),
      ),
    ),
  );

const withAgentSlice = (slicePath: string) =>
  Layer.provide(
    Layer.succeed(AgentScope.AgentScope, {
      ...AgentScope.AgentScope.defaultValue(),
      controlGroups: Effect.succeed({ slice: slicePath, scopes: [] }),
    }),
  );

const read = Effect.gen(function* () {
  const host = yield* HostResources.HostResources;
  const fiber = yield* Effect.forkChild(host.read);
  yield* TestClock.adjust("200 millis");
  return yield* Fiber.join(fiber);
});

describe("HostResources.layer with ancestor cgroup memory", () => {
  it.effect("reports a capped parent slice's memory for an uncapped service", () =>
    Effect.gen(function* () {
      const snapshot = yield* read;

      assert.strictEqual(snapshot.totalMemoryBytes, 256 * MiB);
      // 192 MiB charged to the slice, 32 MiB of it reclaimable page cache.
      assert.strictEqual(snapshot.availableMemoryBytes, 96 * MiB);
    }).pipe(Effect.provide(linuxHost(smallHostdev))),
  );

  it.effect("bounds agents in a slice inside the server's cgroup by its ancestors", () =>
    Effect.gen(function* () {
      const snapshot = yield* read;

      assert.strictEqual(snapshot.totalMemoryBytes, 256 * MiB);
      assert.strictEqual(snapshot.availableMemoryBytes, 96 * MiB);
    }).pipe(
      Effect.provide(
        linuxHost(smallHostdev).pipe(
          withAgentSlice("/hostdev.slice/host-tooling-t3.service/agents.slice"),
        ),
      ),
    ),
  );

  it.effect("keeps host memory when agents run in a slice outside the server's cgroup", () =>
    Effect.gen(function* () {
      const snapshot = yield* read;

      assert.strictEqual(snapshot.totalMemoryBytes, NodeOS.totalmem());
      assert.strictEqual(snapshot.availableMemoryBytes, 400 * MiB);
    }).pipe(Effect.provide(linuxHost(smallHostdev).pipe(withAgentSlice("/t3-agents.slice")))),
  );

  it.effect("reads a container's own memory.max at the cgroup root", () =>
    Effect.gen(function* () {
      const snapshot = yield* read;

      assert.strictEqual(snapshot.totalMemoryBytes, 128 * MiB);
      assert.strictEqual(snapshot.availableMemoryBytes, 80 * MiB);
    }).pipe(
      Effect.provide(
        linuxHost({
          "/proc/self/cgroup": ["0::/\n"],
          "/proc/meminfo": smallHostdev["/proc/meminfo"],
          "/sys/fs/cgroup/memory.max": [`${128 * MiB}\n`],
          "/sys/fs/cgroup/memory.current": [`${48 * MiB}\n`],
        }),
      ),
    ),
  );
});

describe("SlowSpanLog", () => {
  const span = (
    name: string,
    durationMs: number,
    exit: EffectTraceRecord["exit"] = { _tag: "Success" },
  ): EffectTraceRecord => ({
    type: "effect-span",
    name,
    kind: "internal",
    traceId: "trace",
    spanId: name,
    sampled: true,
    startTimeUnixNano: "0",
    endTimeUnixNano: String(durationMs * 1_000_000),
    durationMs,
    attributes: {},
    events: [],
    links: [],
    exit,
  });

  it.effect("keeps slow and failed spans beside the main trace, not fast ones", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped();
        const tracePath = `${directory}/server.trace.ndjson`;
        expect(SlowSpanLog.slowSpanLogPath(tracePath)).toBe(`${directory}/slow-spans.ndjson`);
        const main = yield* makeTraceSink({
          filePath: tracePath,
          maxBytes: 1024 * 1024,
          maxFiles: 2,
          batchWindowMs: 10,
        });
        const sink = yield* SlowSpanLog.withSlowSpanLog(main, {
          filePath: SlowSpanLog.slowSpanLogPath(tracePath),
          batchWindowMs: 10,
        });
        sink.push(span("fast", 3));
        sink.push(span("slow", 1_250));
        sink.push(span("failed", 4, { _tag: "Failure", cause: "Error: refused" }));
        sink.push(span("interrupted", 5, { _tag: "Interrupted", cause: "interrupted" }));
        yield* sink.flush;

        const names = (text: string) =>
          text
            .trim()
            .split("\n")
            .map((line) => (JSON.parse(line) as { name: string }).name);
        expect(names(yield* fs.readFileString(tracePath))).toEqual([
          "fast",
          "slow",
          "failed",
          "interrupted",
        ]);
        expect(names(yield* fs.readFileString(SlowSpanLog.slowSpanLogPath(tracePath)))).toEqual([
          "slow",
          "failed",
        ]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});
