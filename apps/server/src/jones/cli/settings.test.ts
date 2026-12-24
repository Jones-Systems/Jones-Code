import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";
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
