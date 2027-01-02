// oxlint-disable effecttsgo/node-builtin-import -- The desktop fixture binds the same local socket as the CLI.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { JonesRendererProfileRequest } from "@t3tools/contracts/jones/rendererProfile";
import { resolveDesktopAppControlAddress } from "@t3tools/shared/desktopAppControl";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { runCliWith } from "../../binCli.ts";
import { ThreadToolSessionConnector } from "../../cli/thread.ts";
import type { McpToolSession } from "../../mcp/AcpMcpStdioBridge.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../../serverRuntimeState.ts";
import { settingsCommand } from "./settings.ts";

const runCommand = Command.runWith(settingsCommand, { version: "0.0.0" });
const withTransport = <A, E, R>(
  body: (run: typeof runCommand, calls: unknown[]) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "jones-settings-cli-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        // Never a T3 server's port: an unmocked session must not reach a live server.
        port: 1,
      }),
    });
    const calls: unknown[] = [];
    // The CLI reads its session connector from context, so the transport is replaced there.
    const call: McpToolSession["call"] = (tool, input) =>
      Effect.sync(() => {
        const params = Object.fromEntries(
          Object.entries(input).filter(([, value]) => value !== undefined),
        );
        calls.push({ tool, params });
        return { structuredContent: { entries: [] } };
      });
    return yield* body(
      (args) =>
        runCommand([...args, "--base-dir", baseDir]).pipe(
          Effect.provideService(ThreadToolSessionConnector, () => Effect.succeed({ call })),
        ),
      calls,
    );
  }).pipe(
    Effect.scoped,
    Effect.provideService(HostProcess.Environment, {}),
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, TestConsole.layer),
    ),
  );

it.effect(
  "settings set parses scalars and JSON, supports bare strings, and forwards the selected scope",
  () =>
    withTransport((run, calls) =>
      Effect.gen(function* () {
        for (const [input, value] of [
          ["true", true],
          ["false", false],
          ["null", null],
          ["120", 120],
          ['{"enabled":true}', { enabled: true }],
          ['["fixture"]', ["fixture"]],
          ['"null"', "null"],
          ["eager", "eager"],
        ] as const) {
          yield* run([
            "set",
            "fixture",
            input,
            "--project",
            "project:fixture",
            "--environment-id",
            "env:fixture",
            "--json",
          ]);
          expect(calls.at(-1)).toEqual({
            tool: "t3_settings_update",
            params: {
              set: { fixture: value },
              projectId: "project:fixture",
              environmentId: "env:fixture",
            },
          });
        }
        yield* run(["set", "--patch", '{"workflowsEnabled":true,"worktreeAllocation":"eager"}']);
        expect(calls.at(-1)).toEqual({
          tool: "t3_settings_update",
          params: { set: { workflowsEnabled: true, worktreeAllocation: "eager" } },
        });
      }),
    ),
);

it.effect("settings get, list, and reset preserve keys, scope, and the writable-only filter", () =>
  withTransport((run, calls) =>
    Effect.gen(function* () {
      const target = ["--project", "project:fixture", "--environment-id", "env:fixture"];
      const params = { projectId: "project:fixture", environmentId: "env:fixture" };
      yield* run(["list", "--writable-only", ...target]);
      yield* run(["get", "defaultThreadEnvMode", "worktreeAllocation", ...target]);
      yield* run(["reset", "worktreeAllocation", "defaultThreadEnvMode", ...target, "--json"]);
      expect(calls).toEqual([
        { tool: "t3_settings_read", params: { ...params, writableOnly: true } },
        {
          tool: "t3_settings_read",
          params: { ...params, keys: ["defaultThreadEnvMode", "worktreeAllocation"] },
        },
        {
          tool: "t3_settings_update",
          params: { ...params, reset: ["worktreeAllocation", "defaultThreadEnvMode"] },
        },
      ]);
    }),
  ),
);

it.effect("settings set rejects ambiguous arguments and malformed patches before a tool call", () =>
  withTransport((run, calls) =>
    Effect.gen(function* () {
      for (const input of [
        ["set"],
        ["set", "key"],
        ["set", "key", "value", "--patch", "{}"],
        ["set", "--patch", "not-json"],
        ["set", "--patch", "[]"],
      ])
        expect(String(yield* Effect.flip(run(input)))).toContain("Supply a key and value");
      expect(calls).toEqual([]);
    }),
  ),
);

it.effect("settings set prints the refusal reason from a declared AgentSettingsError", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "jones-settings-cli-error-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 1,
      }),
    });
    const call: McpToolSession["call"] = () =>
      Effect.succeed({
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              _tag: "AgentSettingsError",
              code: "invalid_value",
              key: "sidebarButtons",
              message: "Setting sidebarButtons has an invalid value.",
            }),
          },
        ],
      });
    const error = yield* Effect.flip(
      runCommand(["set", "sidebarButtons", "invalid", "--base-dir", baseDir]).pipe(
        Effect.provideService(ThreadToolSessionConnector, () => Effect.succeed({ call })),
      ),
    );
    expect(error.message).toBe("Setting sidebarButtons has an invalid value.");
    expect(yield* TestConsole.errorLines).toContain("Setting sidebarButtons has an invalid value.");
  }).pipe(
    Effect.scoped,
    Effect.provideService(HostProcess.Environment, {}),
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, TestConsole.layer),
    ),
  ),
);

describe("t3 app profile", () => {
  const runCli = (args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
    runCliWith(["app", "profile", ...args], { version: "0.0.0" }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
          FetchHttpClient.layer,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
        ),
      ),
    );

  const temporaryBase = Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-profile-cli-"))),
    (directory) => Effect.promise(() => NodeFSP.rm(directory, { recursive: true, force: true })),
  );

  /** Answers each request with `reply`, or hangs up when it returns undefined. */
  const fakeDesktop = Effect.fn(function* (
    baseDir: string,
    reply: (request: JonesRendererProfileRequest) => object | undefined,
  ) {
    const platform = yield* HostProcess.Platform;
    const userId = yield* HostProcess.UserId;
    const target = resolveDesktopAppControlAddress({
      stateDir: NodePath.join(baseDir, "userdata"),
      platform,
      tempDir: NodeOS.tmpdir(),
      userId,
      joinPath: NodePath.join,
    });
    const received: JonesRendererProfileRequest[] = [];
    const server = NodeNet.createServer((socket) => {
      socket.setEncoding("utf8");
      socket.once("data", (line) => {
        const request = JSON.parse(String(line)) as JonesRendererProfileRequest;
        received.push(request);
        const response = reply(request);
        if (response === undefined) socket.destroy();
        else socket.end(`${JSON.stringify(response)}\n`);
      });
    });
    yield* Effect.acquireRelease(
      Effect.promise(async () => {
        await NodeFSP.mkdir(target.directory!, { recursive: true, mode: 0o700 });
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(target.address, resolve);
        });
      }),
      () => Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
    return received;
  });

  const failure = (args: ReadonlyArray<string>, env?: Record<string, string>) =>
    runCli(args, env).pipe(
      Effect.flip,
      Effect.map((error) => String((error as { readonly message?: unknown }).message)),
    );

  it.live("prints the saved profile's path and summary", () =>
    Effect.gen(function* () {
      const baseDir = yield* temporaryBase;
      const path = NodePath.join(baseDir, "main-window.cpuprofile");
      const frame = { scriptId: "7", url: "t3code://app/assets/main.js", columnNumber: 0 };
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          path,
          JSON.stringify({
            nodes: [
              { id: 1, callFrame: { ...frame, functionName: "burn", lineNumber: 0 }, hitCount: 1 },
            ],
            startTime: 0,
            endTime: 2_000_000,
            samples: [1],
            timeDeltas: [0],
          }),
        ),
      );
      const received = yield* fakeDesktop(baseDir, ({ requestId }) => ({
        version: 1,
        requestId,
        ok: true,
        path,
        appVersion: "1.2.3",
        mainThread: { windowMs: 2_000, taskMs: 1_900, scriptMs: 1_800, layoutMs: 1, styleMs: 2 },
        longTasks: { count: 4, longestMs: 300, totalMs: 900 },
      }));

      yield* runCli(["--seconds", "2", "--json", "--base-dir", baseDir]);
      expect(received).toMatchObject([
        { version: 1, type: "jones-renderer-profile", durationMs: 2_000 },
      ]);
      const [json] = yield* TestConsole.logLines;
      expect(JSON.parse(String(json))).toMatchObject({
        path,
        appVersion: "1.2.3",
        longTasks: { count: 4, longestMs: 300, totalMs: 900 },
        cpu: { busyShare: 1, topSelf: [{ name: "burn", selfMs: 2_000, line: 1 }] },
      });

      yield* runCli(["--base-dir", baseDir]);
      expect(received[1]).toMatchObject({ durationMs: 10_000 });
      const text = String((yield* TestConsole.logLines)[1]);
      expect(text).toContain(path);
      expect(text).toContain("Main thread busy: 95.0%");
      expect(text).toContain("burn  t3code://app/assets/main.js:1:1");
    }).pipe(Effect.scoped, Effect.provide(TestConsole.layer)),
  );

  it.live("asks for an update when an older app does not know the request", () =>
    Effect.gen(function* () {
      const baseDir = yield* temporaryBase;
      yield* fakeDesktop(baseDir, ({ requestId }) => ({
        version: 1,
        requestId,
        ok: false,
        code: "invalid-request",
        message: "The desktop app request is invalid.",
      }));
      expect(yield* failure(["--base-dir", baseDir])).toContain("Update the desktop app");
    }).pipe(Effect.scoped),
  );

  it.live("explains a refused, dropped or impossible recording", () =>
    Effect.gen(function* () {
      const busy = yield* temporaryBase;
      yield* fakeDesktop(busy, ({ requestId }) => ({
        version: 1,
        requestId,
        ok: false,
        code: "busy",
        message: "Another recording of this window is running.",
      }));
      expect(yield* failure(["--base-dir", busy])).toBe(
        "Another recording of this window is running.",
      );

      const dropped = yield* temporaryBase;
      yield* fakeDesktop(dropped, () => undefined);
      expect(yield* failure(["--base-dir", dropped])).toContain("closed the connection");

      const stopped = yield* temporaryBase;
      expect(yield* failure(["--base-dir", stopped])).toContain("Could not reach");
      expect(
        yield* failure(["--base-dir", stopped], { SSH_CONNECTION: "192.0.2.1 1 192.0.2.2 22" }),
      ).toContain("over SSH");
    }).pipe(Effect.scoped),
  );

  it.live("sends nothing for a duration outside 1 to 60 seconds", () =>
    Effect.gen(function* () {
      const baseDir = yield* temporaryBase;
      const received = yield* fakeDesktop(baseDir, () => undefined);
      for (const seconds of ["0", "61"]) {
        yield* Effect.flip(runCli(["--seconds", seconds, "--base-dir", baseDir]));
      }
      expect(received).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(TestConsole.layer)),
  );
});
