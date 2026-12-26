/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it, vi } from "@effect/vitest";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TerminalEvent } from "@t3tools/contracts/terminal";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import * as Schema from "effect/Schema";
import { LegacyOwnedTerminalControl } from "../../../orchestration-v2/RecordedTypes.ts";
import { legacyBootstrapCreateCommandId } from "../../../orchestration-v2/LegacyBootstrap.ts";

import { liveThreadShell } from "../../../mcp/McpToolAccess.testkit.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as TerminalManager from "../../../terminal/Manager.ts";
import * as NativeSetup from "../../../terminal/NativeSetupControl.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../../../project/ProjectSetupScriptRunner.ts";

const decodeLegacyOwnedTerminalControl = Schema.decodeSync(LegacyOwnedTerminalControl);

it.effect("resolves setup scripts through the standalone project service", () => {
  // A ready POSIX line editor receives the command as one bracketed paste.
  const assertObservedCommand = (data: string | undefined, command: string) => {
    assert.ok(data);
    const token = /__T3_SETUP_DONE___([a-f0-9]{32}):/.exec(data)?.[1];
    assert.ok(token);
    const line = `( __t3_command=$(printf '%b_' '${command}'); eval "\${__t3_command%_}" ); printf '\\n__T3_SETUP_DONE___${token}:%s\\n' "$?"`;
    assert.equal(data, `\x1b[200~ ${line}\x1b[201~\r`);
  };
  const listeners = new Set<
    Parameters<TerminalManager.TerminalManager["Service"]["subscribe"]>[0]
  >();
  const emit = (event: TerminalEvent) =>
    Effect.forEach([...listeners], (listener) => listener(event), { discard: true });
  const open = vi.fn((input: Parameters<TerminalManager.TerminalManager["Service"]["open"]>[0]) =>
    Effect.succeed({
      threadId: input.threadId,
      terminalId: input.terminalId,
      cwd: input.cwd,
      worktreePath: input.worktreePath ?? null,
      status: "running" as const,
      pid: 123,
      history: "",
      exitCode: null,
      exitSignal: null,
      label: "Shell",
      updatedAt: "2026-06-20T00:00:00.000Z",
    }).pipe(
      Effect.tap(() =>
        emit({
          type: "output",
          threadId: input.threadId,
          terminalId: input.terminalId,
          data: "\x1b[?2004h",
        }),
      ),
    ),
  );
  const write = vi.fn(
    (_input: Parameters<TerminalManager.TerminalManager["Service"]["write"]>[0]) => Effect.void,
  );
  const closeIdle = vi.fn(
    (_input: Parameters<TerminalManager.TerminalManager["Service"]["closeIdle"]>[0]) => Effect.void,
  );
  const close = vi.fn(
    (_input: Parameters<TerminalManager.TerminalManager["Service"]["close"]>[0]) => Effect.void,
  );
  const subscribe: TerminalManager.TerminalManager["Service"]["subscribe"] = (listener) =>
    Effect.sync(() => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    });
  const projectId = ProjectId.make("project:setup-runner-v2");
  const project = {
    id: projectId,
    title: "Project",
    workspaceRoot: "/repo",
    repositoryIdentity: null,
    faviconPath: null,
    defaultModelSelection: null,
    scripts: [
      {
        id: "setup",
        name: "Setup",
        command: "vp install",
        icon: "configure" as const,
        runOnWorktreeCreate: true,
      },
      {
        id: "clean",
        name: "Clean",
        command: "cargo clean",
        icon: "build" as const,
        runOnWorktreeCreate: false,
        runOnSettle: true,
      },
    ],
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
    deletedAt: null,
  };
  const layer = ProjectSetupScriptRunner.layer.pipe(
    Layer.provide(NodeCrypto.layer),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeedSome(project),
        }),
        Layer.mock(TerminalManager.TerminalManager)({
          open,
          write,
          subscribe,
          closeIdle,
          close,
          getShell: () => Effect.succeed("/bin/bash"),
        }),
        // `thread-linked` was started from a linked environment, `thread-trusted`
        // from one linked with full access; `thread-unread` cannot be read.
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: (threadId) =>
            threadId === ThreadId.make("thread-unread")
              ? Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId }))
              : Effect.succeed(
                  threadId === ThreadId.make("thread-linked")
                    ? {
                        ...liveThreadShell(threadId),
                        linkOrigin: { sessionId: "s", label: "Laptop", access: "auto" as const },
                      }
                    : threadId === ThreadId.make("thread-trusted")
                      ? {
                          ...liveThreadShell(threadId),
                          linkOrigin: {
                            sessionId: "t",
                            label: "Desk",
                            access: "full-access" as const,
                          },
                        }
                      : null,
                ),
        }),
        ServerSettings.layerTest(),
        NodeCrypto.layer,
      ),
    ),
  );

  return Effect.gen(function* () {
    const runner = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
    const result = yield* runner.runForThread({
      threadId: "thread-1",
      projectId,
      worktreePath: "/repo-worktree",
    });
    if (result.status !== "started") return yield* Effect.die("Expected started setup.");
    const { writeCompletion, completion: automaticCompletion, commandWritten, ...started } = result;
    assert.ok(Effect.isEffect(automaticCompletion));
    assert.ok(Effect.isEffect(commandWritten));
    assert.deepEqual(started, {
      status: "started",
      async: true,
      scriptId: "setup",
      scriptName: "Setup",
      scriptCommand: "vp install",
      terminalId: "setup-setup",
      cwd: "/repo-worktree",
    });
    assert.equal(open.mock.calls[0]?.[0].cwd, "/repo-worktree");
    assert.deepEqual(open.mock.calls[0]?.[0].env, {
      T3CODE_PROJECT_ROOT: "/repo",
      T3CODE_WORKTREE_PATH: "/repo-worktree",
      COLORTERM: "",
      T3CODE_TERMINAL_SHELL: "",
      NO_COLOR: "1",
      FORCE_COLOR: "0",
    });
    yield* writeCompletion;
    assertObservedCommand(write.mock.calls[0]?.[0].data, "vp install");
    const lines: string[] = [];
    const observed = yield* runner.runForThread({
      threadId: "thread-1",
      projectId,
      worktreePath: "/repo-worktree",
      observeCompletion: {
        onOutputLine: (line) =>
          Effect.sync(() => {
            lines.push(line);
          }),
      },
    });
    assert.equal(observed.status, "started");
    if (observed.status !== "started") return yield* Effect.die("Expected observed setup.");
    yield* observed.writeCompletion;
    yield* emit({
      type: "output",
      threadId: "thread-1",
      terminalId: "setup-setup",
      data: "Downloading 10%\rDownloading 20%\r\nDone\n",
    });
    assert.deepEqual(lines, ["Downloading 10%", "Downloading 20%", "Done"]);
    yield* emit({ type: "closed", threadId: "thread-1", terminalId: "setup-setup" });

    const settle = yield* runner.runForThread({
      threadId: "thread-1",
      projectId,
      worktreePath: "/repo-worktree",
      trigger: "settle",
    });
    if (settle.status !== "started") return yield* Effect.die("Expected settle setup.");
    yield* settle.writeCompletion;
    const settleTerminalId = settle.terminalId;
    assert.match(settleTerminalId, /^settle-clean-/);
    assertObservedCommand(write.mock.calls.at(-1)?.[0].data, "cargo clean");

    const observedSettle = yield* runner.runForThread({
      threadId: "thread-1",
      projectId,
      worktreePath: "/repo-worktree",
      trigger: "settle",
      observeCompletion: {},
    });
    if (observedSettle.status !== "started")
      return yield* Effect.die("Expected observed settle setup.");
    yield* observedSettle.writeCompletion;
    const observedTerminalId = observedSettle.terminalId;
    assert.notEqual(observedTerminalId, settleTerminalId);
    const token = /__T3_SETUP_DONE___(\w+):/.exec(write.mock.calls.at(-1)?.[0].data ?? "")?.[1];
    const completion = yield* Effect.forkChild(
      observedSettle.status === "started" && observedSettle.completion
        ? observedSettle.completion
        : Effect.die("no completion"),
    );
    yield* emit({
      type: "output",
      threadId: "thread-1",
      terminalId: observedTerminalId,
      data: `\r\n__T3_SETUP_DONE___${token}:0\r\n`,
    });
    yield* Effect.yieldNow;
    assert.equal(closeIdle.mock.calls.length, 0);
    yield* emit({
      type: "output",
      threadId: "thread-1",
      terminalId: observedTerminalId,
      data: "$ ",
    });
    assert.deepEqual((yield* Fiber.join(completion)).exitCode, 0);
    assert.deepEqual(close.mock.calls[0]?.[0], {
      threadId: "thread-1",
      terminalId: observedTerminalId,
      expectedPid: 123,
    });

    // The project's own script never runs for work a link below full access started.
    const opened = open.mock.calls.length;
    const linked = yield* runner.runForThread({
      threadId: "thread-linked",
      projectId,
      worktreePath: "/repo-worktree",
    });
    assert.deepEqual(linked, { status: "skipped-for-link" });
    // Nor for one whose origin cannot be read.
    const unread = yield* runner
      .runForThread({ threadId: "thread-unread", projectId, worktreePath: "/repo-worktree" })
      .pipe(Effect.flip);
    assert.equal(unread._tag, "ProjectSetupScriptOperationError");
    assert.equal(open.mock.calls.length, opened);
    // A full-access link's work runs as this environment's own.
    const trusted = yield* runner.runForThread({
      threadId: "thread-trusted",
      projectId,
      worktreePath: "/repo-worktree",
    });
    assert.equal(trusted.status, "started");
  }).pipe(
    Effect.scoped,
    Effect.provide(layer),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(HostProcess.Environment, { SHELL: "/bin/sh" }),
  );
});

it.effect(
  "legacy setup captures the actual shell and definition before spawn and never re-resolves a captured retry",
  () => {
    const threadId = ThreadId.make("legacy:setup-owner");
    const projectId = ProjectId.make("legacy:setup-owner:project");
    const releaseCommandId = CommandId.make("legacy:setup-owner:C");
    const createCommandId = legacyBootstrapCreateCommandId(threadId, releaseCommandId);
    const binding = decodeLegacyOwnedTerminalControl({
      version: 1,
      threadId,
      runId: "legacy:setup-owner:run",
      terminalId: "legacy:setup-owner:terminal",
      generation: "owned-terminal-generation",
      preparationGeneration: "birth-generation",
      claimEventId: "claim",
      claimSequence: 1,
      claimReceiptSequence: 1,
      birthEventId: "birth",
      birthSequence: 2,
      birthReceiptSequence: 2,
      policy: {
        version: 1,
        createCommandId,
        birthCommandId: `${createCommandId}:initial-message`,
        releaseCommandId,
        projectId,
        threadId,
        messageId: "legacy:setup-owner:M",
        runId: "legacy:setup-owner:run",
        ownsNewThread: true,
        payloadHash: "legacy:setup-owner:payload",
      },
    });
    const script = {
      id: "setup",
      name: "Captured setup",
      command: "synthetic-command",
      icon: "configure" as const,
      runOnWorktreeCreate: true,
      async: false,
    };
    const project = {
      id: projectId,
      title: "Synthetic project",
      workspaceRoot: "/repo",
      repositoryIdentity: null,
      faviconPath: null,
      defaultModelSelection: null,
      scripts: [script],
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
      deletedAt: null,
    };
    let definition:
      | NonNullable<ProjectSetupScriptRunner.LegacySetupPreparationHooks["capturedDefinition"]>
      | undefined;
    const listeners = new Set<
      Parameters<TerminalManager.TerminalManager["Service"]["subscribe"]>[0]
    >();
    const emit = (event: TerminalEvent) =>
      Effect.forEach([...listeners], (listener) => listener(event), { discard: true });
    let spawns = 0;
    const writes: string[] = [];
    const milestones: string[] = [];
    type OpenInput = Parameters<TerminalManager.TerminalManager["Service"]["open"]>[0];
    type OpenHooks = Parameters<TerminalManager.TerminalManager["Service"]["open"]>[1];
    function open(input: OpenInput): Effect.Effect<never>;
    function open(
      input: OpenInput,
      hooks: OpenHooks,
    ): ReturnType<TerminalManager.TerminalManager["Service"]["open"]>;
    function open(
      input: OpenInput,
      hooks?: OpenHooks,
    ): ReturnType<TerminalManager.TerminalManager["Service"]["open"]> {
      return Effect.gen(function* () {
        if (hooks === undefined)
          return yield* Effect.die("Legacy fixture must use the executing owner hooks.");
        yield* hooks.beforeSpawn({
          binding: hooks.binding,
          shell: "/usr/bin/fish",
          shellArgs: ["-l"],
          cwd: input.cwd ?? "/repo",
        });
        milestones.push("spawn");
        spawns++;
        yield* hooks.afterSpawn({
          binding: hooks.binding,
          shell: "/usr/bin/fish",
          shellArgs: ["-l"],
        });
        yield* emit({
          type: "output",
          threadId: input.threadId,
          terminalId: input.terminalId,
          data: "\x1b[?2004h",
        });
        return {
          threadId: input.threadId,
          terminalId: input.terminalId,
          cwd: input.cwd ?? "/repo",
          worktreePath: input.worktreePath ?? null,
          status: "running" as const,
          pid: 123,
          history: "",
          exitCode: null,
          exitSignal: null,
          label: "Shell",
          updatedAt: project.createdAt,
        };
      }).pipe(
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
            new TerminalManager.LegacyTerminalControlError({
              operation: "open",
              detail: "Synthetic owner refused spawn.",
            }),
        ),
      );
    }
    type WriteInput = Parameters<TerminalManager.TerminalManager["Service"]["write"]>[0];
    type WriteHooks = Parameters<TerminalManager.TerminalManager["Service"]["write"]>[1];
    function write(input: WriteInput): Effect.Effect<never>;
    function write(
      input: WriteInput,
      hooks: WriteHooks,
    ): ReturnType<TerminalManager.TerminalManager["Service"]["write"]>;
    function write(
      input: WriteInput,
      hooks?: WriteHooks,
    ): ReturnType<TerminalManager.TerminalManager["Service"]["write"]> {
      return Effect.gen(function* () {
        if (hooks === undefined)
          return yield* Effect.die("Legacy fixture requires a write intent.");
        yield* hooks.beforeWrite();
        milestones.push("write");
        writes.push(input.data);
        yield* hooks.afterWrite("accepted", writes.length);
      }).pipe(
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
            new TerminalManager.LegacyTerminalControlError({
              operation: "write",
              detail: "Synthetic owner refused write.",
            }),
        ),
      );
    }
    const terminal = Layer.mock(TerminalManager.TerminalManager)({
      open,
      write,
      subscribe: (listener) =>
        Effect.sync(() => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        }),
    });
    const hooks: Omit<ProjectSetupScriptRunner.LegacySetupPreparationHooks, "lifetime"> = {
      binding,
      noScript: () => Effect.die("A setup definition exists."),
      beforeSpawn: (selected) =>
        Effect.sync(() => {
          definition = selected;
          milestones.push("open-intent");
        }),
      afterSpawn: () =>
        Effect.sync(() => {
          milestones.push("open-outcome");
        }),
      beforeWrite: () =>
        Effect.sync(() => {
          milestones.push("write-intent");
        }),
      afterWrite: () =>
        Effect.sync(() => {
          milestones.push("write-outcome");
        }),
      afterCompletion: () => Effect.void,
    };
    let settingsReads = 0;
    const settings = Layer.effect(
      ServerSettings.ServerSettingsService,
      Effect.gen(function* () {
        const original = yield* ServerSettings.ServerSettingsService;
        return {
          ...original,
          getSettings: Effect.suspend(() => {
            settingsReads++;
            return settingsReads === 1
              ? original.getSettings
              : Effect.die("Captured setup must not re-read settings.");
          }),
        };
      }),
    ).pipe(Layer.provide(ServerSettings.layerTest()));
    const layer = ProjectSetupScriptRunner.layer.pipe(
      Layer.provide(NodeCrypto.layer),
      Layer.provide(
        Layer.mergeAll(
          terminal,
          settings,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
          }),
          Layer.mock(ProjectService.ProjectService)({
            getById: () => Effect.succeedSome(project),
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const runner = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
      const lifetime = yield* Effect.scope;
      const result = yield* runner.runForThread({
        threadId,
        projectId,
        worktreePath: "/owned",
        legacyPreparation: { ...hooks, lifetime },
      });
      assert.equal(result.status, "started");
      if (result.status !== "started") return yield* Effect.die("Expected legacy setup.");
      yield* result.writeCompletion;
      assert.deepEqual(milestones, [
        "open-intent",
        "spawn",
        "open-outcome",
        "write-intent",
        "write",
        "write-outcome",
      ]);
      if (definition === undefined) return yield* Effect.die("Missing captured definition.");
      assert.equal(definition.shell, "/usr/bin/fish");
      assert.deepEqual(definition.shellArgs, ["-l"]);
      assert.equal(definition.async, false);
      assert.equal(definition.command, script.command);
      assert.match(definition.commandLine, /^begin\rsynthetic-command\rend;/u);
      assert.equal(writes[0], ` ${definition.commandLine}\r`);
      const capturedDefinition = definition;
      const refused = yield* runner
        .runForThread({
          threadId,
          projectId,
          worktreePath: "/owned",
          legacyPreparation: {
            ...hooks,
            lifetime,
            capturedDefinition,
            beforeSpawn: (same) =>
              Effect.gen(function* () {
                assert.deepEqual(same, capturedDefinition);
                return yield* new TerminalManager.LegacyTerminalControlError({
                  operation: "open",
                  detail: "Captured generation is reconciliation-only.",
                });
              }),
          },
        })
        .pipe(Effect.result);
      assert.equal(refused._tag, "Failure");
      assert.equal(spawns, 1);
      assert.lengthOf(writes, 1);
      const changed = yield* runner
        .runForThread({
          threadId,
          projectId,
          worktreePath: "/replacement",
          legacyPreparation: { ...hooks, lifetime, capturedDefinition },
        })
        .pipe(Effect.result);
      assert.equal(changed._tag, "Failure");
      assert.equal(spawns, 1);
      assert.lengthOf(writes, 1);
      assert.equal(settingsReads, 1);
    }).pipe(Effect.scoped, Effect.provide(layer));
  },
);

it.effect(
  "native setup uses its captured terminal owner and completion without ordinary terminal cleanup",
  () => {
    const script = {
      id: "native-setup",
      name: "Native setup",
      command: "synthetic-command",
      icon: "configure" as const,
      runOnWorktreeCreate: true,
    };
    const control = {
      claimId: "fixture-claim",
      effectId: "fixture-setup-effect",
      bootId: "fixture-boot",
      producerId: "fixture-producer",
      threadId: "fixture-native-thread",
      terminalId: "fixture-native-terminal",
      generation: "fixture-generation",
      projectCwd: "/fixture/project",
      worktreePath: "/fixture/worktree",
      definitionDigest: "fixture-definition",
    };
    const order: string[] = [];
    let token: string | undefined;
    const listeners = new Set<
      Parameters<TerminalManager.TerminalManager["Service"]["subscribe"]>[0]
    >();
    const emit = (event: TerminalEvent) =>
      Effect.forEach([...listeners], (listener) => listener(event), { discard: true });
    const layer = ProjectSetupScriptRunner.layer.pipe(
      Layer.provide(NodeCrypto.layer),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
          }),
          ServerSettings.layerTest(),
          Layer.mock(TerminalManager.TerminalManager)({
            openNativeSetup: (input, hooks) =>
              Effect.gen(function* () {
                const plan = {
                  control: hooks.control,
                  shell: "/bin/fish",
                  shellArgs: [],
                  cwd: input.cwd,
                };
                yield* hooks.beforeSpawn(plan);
                order.push("spawn");
                yield* hooks.afterSpawn({ ...plan, pid: 123 });
                yield* emit({
                  type: "output",
                  threadId: input.threadId,
                  terminalId: input.terminalId,
                  data: "\x1b[?2004h",
                });
                return {
                  threadId: input.threadId,
                  terminalId: input.terminalId,
                  cwd: input.cwd,
                  worktreePath: input.worktreePath ?? null,
                  status: "running" as const,
                  pid: 123,
                  history: "",
                  exitCode: null,
                  exitSignal: null,
                  label: "Shell",
                  updatedAt: "2026-10-07T12:00:00Z",
                };
              }).pipe(
                Effect.mapError(
                  () =>
                    // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
                    new NativeSetup.NativeSetupControlError({
                      operation: "open",
                      message: "Synthetic native spawn owner refused",
                    }),
                ),
              ),
            writeNativeSetup: (input, supplied, beforeWrite) =>
              Effect.gen(function* () {
                assert.deepEqual(supplied, control);
                yield* beforeWrite;
                order.push("write");
                assert.isDefined(token);
                assert.isTrue(input.data.includes(`__T3_SETUP_DONE___${token}`));
                yield* emit({
                  type: "output",
                  threadId: input.threadId,
                  terminalId: input.terminalId,
                  data: `__T3_SETUP_DONE___${token}:0\r\nfixture> `,
                });
              }).pipe(
                Effect.mapError(
                  () =>
                    // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
                    new NativeSetup.NativeSetupControlError({
                      operation: "write",
                      message: "Synthetic native write owner refused",
                    }),
                ),
              ),
            observeNativeSetup: (supplied) =>
              Effect.succeed({
                control: supplied,
                status: "running" as const,
                pid: 123,
                writeEntered: true,
                exitCode: null,
              }),
            subscribe: (callback) =>
              Effect.sync(() => {
                listeners.add(callback);
                return () => {
                  listeners.delete(callback);
                };
              }),
            open: () => Effect.die("native setup must not use ordinary open"),
            write: () => Effect.die("native setup must not use ordinary write"),
            closeIdle: () => Effect.die("native setup must retain its terminal"),
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const runner = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
      const result = yield* runner.runForThread({
        threadId: control.threadId,
        worktreePath: control.worktreePath,
        project: {
          id: ProjectId.make("fixture-project"),
          workspaceRoot: control.projectCwd,
          scripts: [script],
        },
        nativePreparation: {
          lifetime: yield* Effect.scope,
          control,
          script,
          beforeSpawn: (plan) =>
            Effect.sync(() => {
              assert.equal(plan.shell, "/bin/fish");
              token = plan.completionToken;
              assert.isTrue(plan.commandLine.includes("$status"));
              order.push("spawn-authority");
            }),
          afterSpawn: () =>
            Effect.sync(() => {
              order.push("spawn-proof");
            }),
          beforeWrite: () =>
            Effect.sync(() => {
              order.push("write-authority");
            }),
          afterCompletion: (completion) =>
            Effect.sync(() => {
              assert.equal(completion.exitCode, 0);
              order.push("completion-proof");
            }),
        },
      });
      assert.equal(result.status, "started");
      if (result.status === "started") {
        assert.equal(result.terminalId, control.terminalId);
        yield* result.writeCompletion;
        assert.equal((yield* result.completion!).exitCode, 0);
      }
      assert.deepEqual(order, [
        "spawn-authority",
        "spawn",
        "spawn-proof",
        "write-authority",
        "write",
        "completion-proof",
      ]);
    }).pipe(Effect.scoped, Effect.provide(layer));
  },
);
