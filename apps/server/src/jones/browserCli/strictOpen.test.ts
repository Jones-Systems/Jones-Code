import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import {
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
} from "@t3tools/contracts/environmentHttp";
import * as NetService from "@t3tools/shared/Net";
import * as Command from "effect/cli/Command";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as TestConsole from "effect/testing/TestConsole";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { browserCommand } from "../../cli/browser.ts";
import * as PreviewHttp from "../../preview/http.ts";
import * as ThreadBrowser from "../../preview/ThreadBrowser.ts";
import { strictOpen } from "./strictOpen.ts";

const url = "https://example.test/login?token=private";
const env = { T3CODE_THREAD_ID: "thread-1", BROWSER: "t3 browser open" };
const options = { url, strict: false, system: false };

it.effect("a terminal never leaks a URL or silently leaves its thread", () =>
  Effect.gen(function* () {
    const openOnHost = vi.fn(() => Effect.void);
    for (const openInThread of [
      () => Effect.fail({ _tag: "OpenFailed", url }),
      () => Effect.succeed({ target: "system" as const }),
    ]) {
      const failure = yield* strictOpen({ ...options, openInThread, openOnHost });
      expect(failure.outcome).toBe("failed");
      expect(JSON.stringify(failure)).not.toContain("private");
    }
    const result = yield* strictOpen({
      ...options,
      openOnHost,
      openInThread: () => Effect.never,
    }).pipe(Effect.forkScoped);
    yield* TestClock.adjust("31 seconds");
    expect(yield* Fiber.join(result)).toMatchObject({
      outcome: "unknown",
      message: expect.stringContaining("t3 browser tabs"),
    });
    expect(openOnHost).not.toHaveBeenCalled();
  }).pipe(Effect.provideService(HostProcess.Environment, env)),
);

it.effect(
  "explicit thread and profile return a structured receipt and --system avoids BROWSER recursion",
  () =>
    Effect.gen(function* () {
      const receipt = {
        target: "app" as const,
        threadId: "thread-2",
        environmentId: "test",
        profileId: "work",
        profileName: "Work",
        tabId: "opened",
      };
      const openInThread = vi.fn(() => Effect.succeed(receipt));
      const openOnHost = vi.fn(() =>
        Effect.gen(function* () {
          expect((yield* HostProcess.Environment).BROWSER).toBeUndefined();
        }),
      );
      const input = { ...options, openInThread, openOnHost };
      expect(yield* strictOpen({ ...input, thread: "thread-2", profile: "Work" })).toEqual({
        ...receipt,
        outcome: "opened",
      });
      expect(openInThread).toHaveBeenCalledWith({ url, threadId: "thread-2", profileId: "Work" });
      expect(yield* strictOpen({ ...input, system: true })).toEqual({
        target: "system",
        outcome: "opened",
      });
      const result = yield* strictOpen({ ...input, strict: true }).pipe(
        Effect.provideService(HostProcess.Environment, {}),
      );
      expect(result.outcome).toBe("failed");
      expect(openOnHost).toHaveBeenCalledOnce();
      expect(openInThread).toHaveBeenCalledOnce();
    }).pipe(Effect.provideService(HostProcess.Environment, env)),
);

it.effect.each(
  [
    ["open", url, "--thread", "thread", "--strict", "--profile", "Work"],
    ["open", url, "--thread", "thread"],
    ["tabs", "--thread", "thread"],
    ["status", "--thread", "thread"],
    ["profiles"],
  ].map((args) => ({ command: args[0], args })),
)("browser $command returns a redacted nonzero JSON failure without a server", ({ args }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const base = yield* fs.makeTempDirectoryScoped({ prefix: "browser-cli-" });
    const previous = process.exitCode;
    try {
      yield* Command.runWith(browserCommand, { version: "1" })([
        ...args,
        "--base-dir",
        base,
        "--json",
      ]);
      expect(process.exitCode).toBe(1);
      const printed = (yield* TestConsole.logLines).join("");
      expect(JSON.parse(printed)).toMatchObject({ outcome: "failed" });
      expect(printed).not.toContain("token");
    } finally {
      process.exitCode = previous;
    }
  }).pipe(
    Effect.provideService(HostProcess.Environment, {}),
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        FetchHttpClient.layer,
        Layer.fresh(TestConsole.layer),
      ),
    ),
  ),
);

class BrowserApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.preview) {}

it.effect("the read scope can list tabs but only preview operators can open a profile", () =>
  Effect.gen(function* () {
    let scope: "orchestration:read" | "preview:operate" = "orchestration:read";
    const environmentId = "test";
    const profiles = [{ id: "work", name: "Work" }];
    const routes = HttpApiBuilder.layer(BrowserApi).pipe(
      Layer.provide(PreviewHttp.layer),
      Layer.provide(
        Layer.succeed(ThreadBrowser.ThreadBrowser, {
          status: (threadId) => ({
            environmentId,
            threadId,
            tabs: [],
            profiles,
            defaultProfileId: "work",
          }),
          open: ({ threadId, profileId }) =>
            Effect.succeed({
              target: "app" as const,
              threadId,
              profileId,
              profileName: "Work",
              environmentId,
              engineLabel: "Built-in browser",
              runtime: "server" as const,
              tabId: "opened",
            }),
        }),
      ),
      Layer.provide(
        Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
          Effect.suspend(() =>
            effect.pipe(
              Effect.provideService(EnvironmentAuthenticatedPrincipal, {
                sessionId: AuthSessionId.make("test"),
                subject: "cli",
                method: "bearer-access-token",
                scopes: new Set([scope]),
              }),
            ),
          ),
        ),
      ),
      Layer.provide(HttpPlatform.layer),
      Layer.provide(Etag.layerWeak),
      Layer.provide(NodeServices.layer),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
    yield* Effect.addFinalizer(() => Effect.promise(dispose));
    const get = Effect.promise(() =>
      handler(new Request("http://localhost/api/preview/status?threadId=test")),
    );
    const post = Effect.promise(() =>
      handler(
        new Request("http://localhost/api/preview/open", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url, threadId: "test", profileId: "work" }),
        }),
      ),
    );
    const status = yield* get;
    expect(yield* Effect.promise(() => status.json())).toEqual({
      environmentId,
      threadId: "test",
      tabs: [],
      profiles,
      defaultProfileId: "work",
    });
    expect((yield* post).status).toBe(403);
    scope = "preview:operate";
    expect((yield* get).status).toBe(403);
    const receipt = yield* post;
    expect(yield* Effect.promise(() => receipt.json())).toEqual({
      target: "app",
      threadId: "test",
      profileId: "work",
      profileName: "Work",
      environmentId,
      engineLabel: "Built-in browser",
      runtime: "server",
      tabId: "opened",
    });
  }),
);
