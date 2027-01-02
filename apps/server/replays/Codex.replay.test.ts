import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, beforeAll, describe, it } from "@effect/vitest";
import * as ReplayWorkspace from "@t3tools/provider-testing/replayWorkspace";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as References from "effect/References";
import * as Tracer from "effect/Tracer";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Predicate from "effect/Predicate";
import { vi } from "vite-plus/test";

import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";
import { materializeReplayTranscriptWorkspace } from "@t3tools/provider-testing/replayTranscript";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import soundWire from "../src/provider/testFixtures/codexSoundWire.json" with { type: "json" };
import { projectionFor } from "../testkit/fixtures/shared.ts";
import { CodexOrchestratorReplayHarness } from "../src/orchestration-v2/Adapters/CodexAdapter.testkit.ts";
import * as ProviderTurnStartFixtures from "../testkit/ProviderTurnStartFixtures.ts";
import {
  findReplayFixture,
  itRunsReplayFixtures,
  runReplayFixture,
} from "../testkit/ProviderReplayFixtures.ts";

const sharedFixtureState = vi.hoisted(() => ({
  supportContext: undefined as
    | Context.Context<Layer.Success<typeof ProviderTurnStartFixtures.layer>>
    | undefined,
  spawner: undefined as ChildProcessSpawner.ChildProcessSpawner["Service"] | undefined,
  psLstart: undefined as string | undefined,
  cwdGitRevParse: new Map<string, string | Buffer>(),
}));

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Offload git subprocess spawns to a lightweight Linux proxy process across concurrent replay fixtures.
vi.mock("@effect/platform-node/NodeServices", async (importOriginal) => {
  const [actual, EffectMod, LayerMod, SpawnerMod] = await Promise.all([
    importOriginal<typeof import("@effect/platform-node/NodeServices")>(),
    import("effect/Effect"),
    import("effect/Layer"),
    import("effect/process/ChildProcessSpawner"),
  ]);
  const layer = LayerMod.unwrap(
    EffectMod.sync(() =>
      sharedFixtureState.spawner === undefined
        ? actual.layer
        : LayerMod.mergeAll(
            actual.layer,
            LayerMod.succeed(SpawnerMod.ChildProcessSpawner, sharedFixtureState.spawner),
          ),
    ),
  );
  return { ...actual, layer };
});

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Share the read-only isolated support services across replay fixtures while keeping BackgroundCompactionService fresh per test.
vi.mock("../testkit/ProviderTurnStartFixtures.ts", async (importOriginal) => {
  const [actual, EffectMod, LayerMod, BackgroundCompactionMod] = await Promise.all([
    importOriginal<typeof import("../testkit/ProviderTurnStartFixtures.ts")>(),
    import("effect/Effect"),
    import("effect/Layer"),
    import("../src/orchestration-v2/BackgroundCompactionService.ts"),
  ]);
  const layer = LayerMod.unwrap(
    EffectMod.sync(() =>
      sharedFixtureState.supportContext === undefined
        ? actual.layer
        : LayerMod.mergeAll(
            LayerMod.succeedContext(sharedFixtureState.supportContext as never),
            BackgroundCompactionMod.layer,
          ),
    ),
  );
  return { ...actual, layer };
});

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Cache this process's constant `/bin/ps` lstart across concurrent replay fixtures.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const execFile = ((
    file: string,
    argsOrOptions?: unknown,
    optionsOrCallback?: unknown,
    maybeCallback?: unknown,
  ) => {
    const args = Array.isArray(argsOrOptions) ? (argsOrOptions as readonly string[]) : undefined;
    const callback =
      typeof maybeCallback === "function"
        ? maybeCallback
        : typeof optionsOrCallback === "function"
          ? optionsOrCallback
          : typeof argsOrOptions === "function"
            ? argsOrOptions
            : undefined;
    if (
      callback !== undefined &&
      file === "/bin/ps" &&
      args?.length === 4 &&
      args[0] === "-p" &&
      args[1] === String(process.pid) &&
      args[2] === "-o" &&
      args[3] === "lstart="
    ) {
      if (sharedFixtureState.psLstart !== undefined) {
        queueMicrotask(() => callback(null, sharedFixtureState.psLstart, ""));
        return undefined as never;
      }
      const wrapped = (error: unknown, stdout: unknown, stderr: unknown) => {
        if (!error && typeof stdout === "string" && stdout.trim()) {
          sharedFixtureState.psLstart = stdout;
        }
        callback(error, stdout, stderr);
      };
      if (typeof maybeCallback === "function") {
        return actual.execFile(file, args, optionsOrCallback as never, wrapped as never);
      }
      return actual.execFile(file, args, wrapped as never);
    }
    if (callback !== undefined && file === "git" && args !== undefined) {
      const cIndex = args.indexOf("-C");
      const cwd = cIndex >= 0 ? args[cIndex + 1] : undefined;
      const revParseIndex = args.indexOf("rev-parse");
      if (cwd === process.cwd() && revParseIndex >= 0) {
        const options =
          typeof maybeCallback === "function" &&
          typeof optionsOrCallback === "object" &&
          optionsOrCallback !== null
            ? (optionsOrCallback as { readonly encoding?: unknown })
            : undefined;
        const encodingKey = options?.encoding === undefined ? "" : String(options.encoding);
        const key = `${cwd}\0${args.slice(revParseIndex).join("\0")}\0${encodingKey}`;
        const cached = sharedFixtureState.cwdGitRevParse.get(key);
        if (cached !== undefined) {
          queueMicrotask(() =>
            callback(
              null,
              Buffer.isBuffer(cached) ? Buffer.from(cached) : cached,
              Buffer.isBuffer(cached) ? Buffer.alloc(0) : "",
            ),
          );
          return undefined as never;
        }
        const wrapped = (error: unknown, stdout: unknown, stderr: unknown) => {
          if (!error && (typeof stdout === "string" || Buffer.isBuffer(stdout))) {
            const text = typeof stdout === "string" ? stdout : stdout.toString("utf8");
            if (text.trim()) {
              sharedFixtureState.cwdGitRevParse.set(
                key,
                Buffer.isBuffer(stdout) ? Buffer.from(stdout) : stdout,
              );
            }
          }
          callback(error, stdout, stderr);
        };
        if (typeof maybeCallback === "function") {
          return actual.execFile(file, args, optionsOrCallback as never, wrapped as never);
        }
        return actual.execFile(file, args, wrapped as never);
      }
    }
    return actual.execFile(
      file as never,
      argsOrOptions as never,
      optionsOrCallback as never,
      maybeCallback as never,
    );
  }) as typeof actual.execFile;
  return { ...actual, execFile };
});

beforeAll(() =>
  Effect.gen(function* () {
    const spawner =
      (yield* HostProcess.Platform) === "linux"
        ? yield* Layer.build(
            NodeChildProcessSpawner.layerProxyProcess({
              executable: yield* HostProcess.ExecutablePath,
              env: {
                ...(yield* HostProcess.Environment),
                ELECTRON_RUN_AS_NODE: "1",
                NODE_OPTIONS: undefined,
                WATCH_REPORT_DEPENDENCIES: undefined,
              },
            }).pipe(Layer.provide(NodeServices.layer)),
          ).pipe(
            Effect.map((ctx) => Context.get(ctx, ChildProcessSpawner.ChildProcessSpawner)),
            Effect.orElseSucceed(() => undefined),
          )
        : undefined;
    sharedFixtureState.spawner = spawner;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        sharedFixtureState.spawner = undefined;
        sharedFixtureState.psLstart = undefined;
        sharedFixtureState.cwdGitRevParse.clear();
      }),
    );
    // Warm up the in-memory SQLite migration template before concurrent fixtures start.
    yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerMemory));
    yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerMemory));
    sharedFixtureState.supportContext = yield* Layer.build(ProviderTurnStartFixtures.layer);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        sharedFixtureState.supportContext = undefined;
      }),
    );
    // Build one real linked-worktree git checkpoint workspace template and clone it per fixture
    // when no custom workspaceFiles are supplied, avoiding 9 git spawns per replay test.
    const originalCheckpointWorkspace = ReplayWorkspace.checkpointWorkspace;
    const templateWorkspace = yield* originalCheckpointWorkspace("codex-replay-template");
    const templateSeed = yield* Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(templateWorkspace);
      const gitFile = (yield* fs.readFileString(path.join(root, ".git"))).trim();
      const prefix = "gitdir: ";
      if (!gitFile.startsWith(prefix)) {
        return yield* Effect.die("Expected a linked Git worktree");
      }
      const gitDir = path.relative(root, path.resolve(root, gitFile.slice(prefix.length)));
      if (!gitDir.startsWith(path.join(".fixture-primary", ".git", "worktrees") + path.sep)) {
        return yield* Effect.die("Expected the replay Git directory to be inside the template");
      }
      const commonDir = (yield* fs.readFileString(path.join(root, gitDir, "commondir"))).trim();
      if (
        path.isAbsolute(commonDir) ||
        path.resolve(root, gitDir, commonDir) !== path.join(root, ".fixture-primary", ".git")
      ) {
        return yield* Effect.die("Expected the Git common directory to relocate with the template");
      }
      return { root, gitDir };
    }).pipe(Effect.provide(NodeServices.layer));
    const toGitPointerPath = (value: string) => value.replaceAll("\\", "/");
    const cloneTemplateWorkspace = Effect.fn("CodexReplay.cloneTemplateWorkspace")(
      function* (fixtureName: string) {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped({
          prefix: `t3-orchestrator-v2-${fixtureName}-`,
        });
        const root = yield* fs.realPath(cwd);
        yield* fs.copy(templateSeed.root, root, { overwrite: true });
        const gitFile = path.join(root, ".git");
        const gitDirectory = path.join(root, templateSeed.gitDir);
        yield* fs.writeFileString(gitFile, `gitdir: ${toGitPointerPath(gitDirectory)}\n`);
        yield* fs.writeFileString(
          path.join(gitDirectory, "gitdir"),
          `${toGitPointerPath(gitFile)}\n`,
        );
        return cwd;
      },
      // Keep scope cleanup from racing the filesystem copy on interruption.
      Effect.uninterruptible,
      Effect.provide(NodeServices.layer),
    );
    const checkpointSpy = vi
      .spyOn(ReplayWorkspace, "checkpointWorkspace")
      .mockImplementation((name, files) =>
        files === undefined || Object.keys(files).length === 0
          ? cloneTemplateWorkspace(name)
          : originalCheckpointWorkspace(name, files),
      );
    yield* Effect.addFinalizer(() => Effect.sync(() => checkpointSpy.mockRestore()));
  }),
);

/** A transcript borrowed from another scenario names the thread after that scenario's title. */
const renameRecordedThread =
  (recordedScenario: string, scenario: string) =>
  (transcript: ProviderReplayTranscript): ProviderReplayTranscript => ({
    ...transcript,
    entries: transcript.entries.map((entry) =>
      entry.type === "expect_outbound" &&
      Predicate.isObject(entry.frame) &&
      entry.frame.method === "thread/name/set" &&
      Predicate.isObject(entry.frame.params) &&
      entry.frame.params.name === `Replay fixture: ${recordedScenario}`
        ? {
            ...entry,
            frame: {
              ...entry.frame,
              params: { ...entry.frame.params, name: `Replay fixture: ${scenario}` },
            },
          }
        : entry,
    ),
  });

describe.concurrent("Codex replay fixtures", () => {
  itRunsReplayFixtures("codex", (input) =>
    runReplayFixture({
      ...input,
      harness: CodexOrchestratorReplayHarness,
      materializeWorkspace: (transcript, workspace) =>
        Effect.succeed(materializeReplayTranscriptWorkspace(transcript, workspace)),
      ...(input.driver.recordedScenario === undefined
        ? {}
        : {
            transformTranscript: renameRecordedThread(
              input.driver.recordedScenario,
              input.fixtureName,
            ),
          }),
    }).pipe(
      Effect.provide(NodeCrypto.layerSecureRandom),
      Effect.provideService(Logger.CurrentLoggers, new Set()),
      Effect.provideService(References.MinimumLogLevel, "None"),
      Effect.provideService(References.TracerEnabled, false),
    ),
  );

  it.effect("keeps the streamed answer interrupted by a steer before the new reply", () =>
    Effect.gen(function* () {
      const fixture = findReplayFixture("message_steering")!;
      const driver = fixture.providers.find((provider) => provider.driver === "codex")!;
      const result = yield* runReplayFixture({
        fixtureName: fixture.name,
        buildInput: fixture.buildInput,
        driver,
        harness: CodexOrchestratorReplayHarness,
        materializeWorkspace: (transcript, workspace) =>
          Effect.succeed(materializeReplayTranscriptWorkspace(transcript, workspace)),
        // When the steer lands during the first answer, Codex omits its item/completed.
        transformTranscript: (transcript) => ({
          ...transcript,
          entries: transcript.entries.filter(
            (entry) =>
              entry.type !== "emit_inbound" ||
              entry.label !== "item/completed" ||
              !Predicate.isObject(entry.frame) ||
              !Predicate.isObject(entry.frame.params) ||
              !Predicate.isObject(entry.frame.params.item) ||
              entry.frame.params.item.text !== "steering fixture initial response",
          ),
        }),
      });
      const projection = projectionFor(result, fixture.name);
      assert.deepEqual(
        projection.visibleTurnItems.flatMap(({ item }) =>
          item.type === "assistant_message"
            ? [[item.text, item.phase, item.status, item.streaming]]
            : item.type === "user_message"
              ? [[item.type]]
              : [],
        ),
        [
          ["user_message"],
          ["steering fixture initial response", "final_answer", "interrupted", false],
          ["user_message"],
          ["steering fixture observed", "final_answer", "completed", false],
        ],
      );
      assert.deepEqual(
        projection.messages.filter((message) => message.role === "assistant").map((m) => m.text),
        ["steering fixture initial response", "steering fixture observed"],
      );
    }).pipe(Effect.provide(NodeCrypto.layerSecureRandom)),
  );

  it.effect("shows the model and effort Codex reports when it starts a native child", () => {
    const fixture = findReplayFixture("subagent_v2")!;
    const driver = fixture.providers.find((provider) => provider.driver === "codex")!;
    return runReplayFixture({
      fixtureName: fixture.name,
      buildInput: fixture.buildInput,
      driver: {
        ...driver,
        assertOutput: (result) => {
          const subagent = projectionFor(result, fixture.name).subagents[0]!;
          const child = result.shellSnapshot.threads.find(
            (thread) => thread.id === subagent.childThreadId,
          );
          assert.equal(subagent.model, "gpt-6-astra");
          assert.deepEqual(child?.modelSelection, {
            instanceId: subagent.providerInstanceId,
            model: "gpt-6-astra",
            options: [{ id: "reasoningEffort", value: "medium" }],
          });
        },
      },
      harness: CodexOrchestratorReplayHarness,
      materializeWorkspace: (transcript, workspace) =>
        Effect.succeed(materializeReplayTranscriptWorkspace(transcript, workspace)),
      // The recording predates Codex 0.162, which added these two fields to both launch items.
      transformTranscript: (transcript) => ({
        ...transcript,
        entries: transcript.entries.map((entry) =>
          entry.type === "emit_inbound" &&
          Predicate.isObject(entry.frame) &&
          Predicate.isObject(entry.frame.params) &&
          Predicate.isObject(entry.frame.params.item) &&
          entry.frame.params.item.type === "subAgentActivity" &&
          entry.frame.params.item.kind === "started"
            ? {
                ...entry,
                frame: {
                  ...entry.frame,
                  params: {
                    ...entry.frame.params,
                    item: {
                      ...entry.frame.params.item,
                      model: "gpt-6-astra",
                      reasoningEffort: "medium",
                    },
                  },
                },
              }
            : entry,
        ),
      }),
    }).pipe(Effect.provide(NodeCrypto.layerSecureRandom));
  });

  it.effect("persists the recorded Sound result as one playable assistant message", () => {
    const fixture = findReplayFixture("simple")!;
    const driver = fixture.providers.find((provider) => provider.driver === "codex")!;
    return runReplayFixture({
      fixtureName: fixture.name,
      buildInput: () => ({
        steps: [
          ...fixture.buildInput().steps,
          {
            type: "await_run_status",
            targetRunIndex: 1,
            status: "completed",
            waitForTurnItemType: "assistant_message",
          },
        ],
      }),
      driver: {
        ...driver,
        // The app-server remains open while the WAV finishes downloading after the turn.
        transcriptEntriesThroughLabel: "turn/completed",
        assertOutput: (result) => {
          const projection = projectionFor(result, fixture.name);
          const replies = projection.messages.filter((message) => message.role === "assistant");
          assert.lengthOf(replies, 1);
          const message = replies[0]!;
          assert.lengthOf(message.attachments, 1);
          const attachment = message.attachments[0]!;
          assert.equal(attachment.mimeType, "audio/wav");
          assert.include(message.text, `![${attachment.name}](<`);
          assert.include(message.text, `${attachment.id}.wav>)`);
          const visible = projection.visibleTurnItems
            .map(({ item }) => item)
            .filter((item) => item.type === "assistant_message");
          assert.lengthOf(visible, 1);
          assert.equal(visible[0]?.text, message.text);
          assert.isEmpty(visible[0]?.attachments ?? []);
          assert.notInclude(JSON.stringify(projection), "?sig=private");
        },
      },
      harness: CodexOrchestratorReplayHarness,
      materializeWorkspace: (transcript, workspace) =>
        Effect.succeed(materializeReplayTranscriptWorkspace(transcript, workspace)),
      // Replace the simple fixture's text reply with the recorded Sound call in the same turn.
      transformTranscript: (transcript) => ({
        ...transcript,
        entries: transcript.entries.flatMap((entry): ProviderReplayTranscript["entries"] => {
          if (
            entry.type !== "emit_inbound" ||
            !Predicate.isObject(entry.frame) ||
            !Predicate.isObject(entry.frame.params)
          )
            return [entry];
          if (entry.label === "item/agentMessage/delta") return [];
          const params = { ...entry.frame.params };
          if (entry.label === "turn/completed" && Predicate.isObject(params.turn)) {
            params.turn = { ...params.turn, items: [] };
          } else if (Predicate.isObject(params.item) && params.item.type === "agentMessage") {
            params.item =
              entry.label === "item/started"
                ? { ...soundWire.item, status: "inProgress", result: null }
                : soundWire.item;
          } else {
            return [entry];
          }
          return [{ ...entry, frame: { ...entry.frame, params } }];
        }),
      }),
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, () =>
        Promise.resolve(new Response(Buffer.from(soundWire.wavHex, "hex"))),
      ),
      Effect.provide(NodeCrypto.layerSecureRandom),
    );
  });

  it.effect.each([true, false])("records prompt delivery after Stop (received: %s)", (received) =>
    Effect.gen(function* () {
      const fixture = findReplayFixture("turn_interrupt")!;
      const driver = fixture.providers.find((provider) => provider.driver === "codex")!;
      const result = yield* runReplayFixture({
        fixtureName: fixture.name,
        buildInput: fixture.buildInput,
        driver,
        harness: CodexOrchestratorReplayHarness,
        materializeWorkspace: (transcript, workspace) =>
          Effect.succeed(materializeReplayTranscriptWorkspace(transcript, workspace)),
        // In the early-Stop trace Codex sends the same terminal notification without the user item.
        transformTranscript: (transcript) => ({
          ...transcript,
          entries: transcript.entries.filter(
            (entry) =>
              received ||
              entry.type !== "emit_inbound" ||
              (entry.label !== "item/started" && entry.label !== "item/completed"),
          ),
        }),
      });
      const projection = [...result.projections.values()][0];
      assert.equal(projection?.providerTurns[0]?.promptDropped, received ? undefined : true);
    }).pipe(Effect.provide(NodeCrypto.layerSecureRandom)),
  );
});

it.effect(
  "persists recorded Codex snapshots through provider transactions in the real run consumer",
  () =>
    Effect.gen(function* () {
      const fixture = findReplayFixture("multi_turn")!;
      const driver = fixture.providers.find((provider) => provider.driver === "codex")!;
      const writes: Array<{ readonly parent: string | undefined; readonly count: number }> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (time, exit) => {
            end(time, exit);
            if (span.name === "orchestrationV2.EventSink.providerBatch") {
              const parent =
                span.parent._tag === "Some" && span.parent.value._tag === "Span"
                  ? span.parent.value.name
                  : undefined;
              writes.push({
                parent,
                count: Number(span.attributes.get("orchestration_v2.batch_writes")),
              });
            }
          };
          return span;
        },
      });
      yield* runReplayFixture({
        fixtureName: fixture.name,
        buildInput: fixture.buildInput,
        driver,
        harness: CodexOrchestratorReplayHarness,
        materializeWorkspace: (transcript, workspace) =>
          Effect.succeed(materializeReplayTranscriptWorkspace(transcript, workspace)),
      }).pipe(Effect.withTracer(tracer), Effect.withTracerEnabled(true));
      // Each run promotion checks its outbox claim inside a separate provider batch.
      assert.deepEqual(
        writes
          .filter(({ parent }) => parent === "ProviderTurnStartService.writeWithStartClaim")
          .map(({ count }) => count),
        [1, 1],
        JSON.stringify(writes),
      );
      const snapshotWrites = writes.filter(
        ({ parent }) => parent === "orchestrationV2.ProviderCommitBatch.flush",
      );
      assert.equal(
        snapshotWrites.reduce((total, { count }) => total + count, 0),
        6,
        JSON.stringify(writes),
      );
      assert.equal(
        writes.reduce((total, { count }) => total + count, 0),
        8,
      );
      assert.isTrue(writes.every(({ count }) => count <= 3));
    }).pipe(Effect.provide(NodeCrypto.layerSecureRandom)),
);
