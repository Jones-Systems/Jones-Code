import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthSessionId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
} from "@t3tools/contracts/environmentHttp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Etag from "effect/http/Etag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";

import packageJson from "../../package.json" with { type: "json" };
import { strictOpen } from "../jones/browserCli/strictOpen.ts";
import * as PreviewHttp from "../preview/http.ts";
import * as PreviewBrowserHost from "../preview/PreviewBrowserHost.ts";
import * as ThreadBrowser from "../preview/ThreadBrowser.ts";
import { browserCommand, openBrowserUrl } from "./browser.ts";

const USERNS_RESTRICTION = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
const BROWSER_ROOT = "/home/me/.t3/tools/chrome-headless-shell";
const BROWSER = `${BROWSER_ROOT}/linux64/154/chrome-headless-shell`;

const notFound = (method: string, path: string) =>
  PlatformError.systemError({
    _tag: "NotFound",
    module: "FileSystem",
    method,
    pathOrDescriptor: path,
  });

/**
 * A French-locale Ubuntu host with the browser installed and a system font: either the userns
 * restriction on, or the restriction off and the browser missing libasound.
 */
const runSetup = (input: {
  readonly profile: string | undefined;
  readonly missingAudioLibrary?: boolean;
  readonly nonroot?: boolean;
  readonly launchError?: string;
}) => {
  const environment = { SUDO_USER: input.nonroot ? undefined : "me", LC_ALL: "fr_FR.UTF-8" };
  const files = new Map([
    [USERNS_RESTRICTION, input.missingAudioLibrary ? "0\n" : "1\n"],
    [BROWSER, ""],
    ["/usr/bin/apt-get", ""],
  ]);
  if (input.profile !== undefined) {
    files.set(PreviewBrowserHost.APPARMOR_PROFILE_PATH, input.profile);
  }
  const directories = new Map([
    [BROWSER_ROOT, ["linux64"]],
    [`${BROWSER_ROOT}/linux64`, ["154"]],
  ]);
  const commands: Array<string> = [];
  const fileSystem = FileSystem.makeNoop({
    exists: (path) => Effect.succeed(files.has(path)),
    readFileString: (path) => {
      const content = files.get(path);
      return content === undefined
        ? Effect.fail(notFound("readFileString", path))
        : Effect.succeed(content);
    },
    readDirectoryEntries: (path) => {
      const entries = directories.get(path);
      return entries === undefined
        ? Effect.fail(notFound("readDirectoryEntries", path))
        : Effect.succeed(entries.map((name) => ({ name, type: "Directory" as const })));
    },
    writeFileString: (path, content) => Effect.sync(() => void files.set(path, content)),
  });
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      if (command._tag !== "StandardCommand") throw new Error("Expected a standard command");
      const { command: name, args, options } = command;
      commands.push([name, ...args].join(" "));
      let output = "";
      if (name === "fc-match") output = "/usr/share/fonts/sans.ttf";
      if (name === BROWSER) {
        output = input.missingAudioLibrary
          ? "error while loading shared libraries: libasound.so.2: cannot open shared object file\n"
          : "Chrome 154\n";
      }
      if (name === "apt-cache") {
        const locale = options.env?.LC_ALL ?? environment.LC_ALL;
        const field = locale === "C" ? "Candidate:" : "Candidat :";
        output = args
          .slice(1)
          .map((pkg) => `${pkg}:\n  ${field} ${pkg === "libasound2" ? "1.2.8-1" : "(none)"}\n`)
          .join("");
      }
      const launching = args.includes("about:blank");
      const stderr = launching ? (input.launchError ?? "") : "";
      if (launching) output = stderr ? "" : "<html><head></head><body></body></html>";
      const code = ChildProcessSpawner.ExitCode(stderr ? 1 : 0);
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(code),
        exitStatus: Effect.succeed({ _tag: "Exited", code }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(output)),
        stderr: Stream.make(new TextEncoder().encode(stderr)),
        all: Stream.make(new TextEncoder().encode(output + stderr)),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return Effect.gen(function* () {
    yield* Command.runWith(browserCommand, { version: packageJson.version })([
      "setup",
      "--base-dir",
      "/home/me/.t3",
    ]);
    return {
      output: (yield* TestConsole.logLines).join("\n"),
      profile: files.get(PreviewBrowserHost.APPARMOR_PROFILE_PATH),
      launches: commands.filter((command) => command.includes("about:blank")),
      loads: commands.filter((command) => command.startsWith("apparmor_parser")),
      aptCacheCalls: commands.filter((command) => command.startsWith("apt-cache ")),
      audioPackages: commands
        .find((command) => command.startsWith("apt-get install "))
        ?.split(" ")
        .filter((arg) => arg.startsWith("libasound")),
    };
  }).pipe(
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(HostProcess.UserId, input.nonroot ? 1000 : 0),
    Effect.provideService(HostProcess.Environment, environment),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        FetchHttpClient.layer,
        Layer.fresh(TestConsole.layer),
      ),
    ),
  );
};

const LOAD = `apparmor_parser -r ${PreviewBrowserHost.APPARMOR_PROFILE_PATH}`;
const PROBE = `${BROWSER} --headless --dump-dom about:blank`;

it.effect.each([true, false])(
  "reports a blocked sandbox despite an installed profile (nonroot: %s)",
  (nonroot) =>
    Effect.gen(function* () {
      const result = yield* runSetup({
        profile: PreviewBrowserHost.APPARMOR_PROFILE,
        nonroot,
        launchError: "[FATAL] No usable sandbox!",
      });
      expect(result.output).not.toContain("ready");
      expect(result.output).not.toContain("browser setup");
      expect(result.output).toContain("container's host");
      expect(result.output).toContain(PreviewBrowserHost.APPARMOR_PROFILE_PATH);
      expect(result.loads).toEqual(nonroot ? [] : [LOAD]);
      expect(result.launches).toEqual([nonroot ? PROBE : `runuser -u me -- ${PROBE}`]);
    }),
);

it.effect("reports ready when the same nonroot browser starts with its sandbox", () =>
  Effect.gen(function* () {
    const result = yield* runSetup({ profile: PreviewBrowserHost.APPARMOR_PROFILE, nonroot: true });
    expect(result.output).toContain("This host is ready for T3's browser.");
    expect(result.launches).toEqual([PROBE]);
    expect(result.loads).toEqual([]);
  }),
);

it.effect("does not mistake an unrelated Chrome failure for readiness or a sandbox denial", () =>
  Effect.gen(function* () {
    const result = yield* runSetup({
      profile: PreviewBrowserHost.APPARMOR_PROFILE,
      nonroot: true,
      launchError: "Failed to create a temporary directory",
    });
    expect(result.output).toContain("Could not verify");
    expect(result.output).not.toMatch(/ready|container|browser setup/);
  }),
);

it.effect.each([
  {
    label: "writes and loads a missing profile",
    profile: undefined,
    written: PreviewBrowserHost.APPARMOR_PROFILE,
    said: "Wrote and loaded",
  },
])("t3 browser setup as root $label", (input) =>
  Effect.gen(function* () {
    const result = yield* runSetup({ profile: input.profile });
    expect(result.loads).toEqual([LOAD]);
    expect(result.profile).toBe(input.written);
    expect(result.output).toContain(input.said);
    expect(result.output).toContain("This host is ready for T3's browser.");
  }),
);

it.effect("t3 browser setup asks apt once, only about libraries with a t64 alternative", () =>
  Effect.gen(function* () {
    const result = yield* runSetup({
      profile: PreviewBrowserHost.APPARMOR_PROFILE,
      missingAudioLibrary: true,
    });
    expect(result.aptCacheCalls).toEqual([
      `apt-cache policy ${PreviewBrowserHost.DEBIAN_PACKAGES.filter((names) => names.length > 1)
        .flat()
        .join(" ")}`,
    ]);
    expect(result.audioPackages).toEqual(["libasound2"]);
  }),
);

const OAUTH_URL = "https://github.com/login/device?code=AB&next=/";
const inThread = (url: string) =>
  `Opened in T3 Code's browser. If the page does not load, use this URL: ${url}`;
const onHost = (url: string) =>
  `Opened in this host's default browser. If no page opens, use this URL: ${url}`;
const nowhere = (url: string) => `No browser could open the page. Use this URL: ${url}`;

it.effect.each([
  {
    label: "opens a web page in the terminal's thread",
    env: { T3CODE_THREAD_ID: "thread-1", BROWSER: "/t3/bin/t3-browser" },
    url: OAUTH_URL,
    thread: "app" as const,
    hostFails: false,
    expected: { thread: [OAUTH_URL], host: [], printed: [inThread(OAUTH_URL)] },
  },
  {
    label: "opens on this host when the server says links open there",
    env: { T3CODE_THREAD_ID: "thread-1", BROWSER: "/t3/bin/t3-browser" },
    url: OAUTH_URL,
    thread: "system" as const,
    hostFails: false,
    expected: { thread: [OAUTH_URL], host: [OAUTH_URL], printed: [onHost(OAUTH_URL)] },
  },
  {
    label: "opens on this host when T3 cannot",
    env: { T3CODE_THREAD_ID: "thread-1", BROWSER: "/t3/bin/t3-browser", Browser: "x" },
    url: OAUTH_URL,
    thread: "fails" as const,
    hostFails: false,
    expected: { thread: [OAUTH_URL], host: [OAUTH_URL], printed: [onHost(OAUTH_URL)] },
  },
  {
    label: "opens on this host outside a thread's terminal",
    env: { BROWSER: "/t3/bin/t3-browser" },
    url: OAUTH_URL,
    thread: "app" as const,
    hostFails: false,
    expected: { thread: [], host: [OAUTH_URL], printed: [onHost(OAUTH_URL)] },
  },
  ...["file:///tmp/report.html", "javascript:alert(1)", "example.com"].map((url) => ({
    label: `leaves ${url} to this host`,
    env: { T3CODE_THREAD_ID: "thread-1" },
    url,
    thread: "app" as const,
    hostFails: false,
    expected: { thread: [], host: [url], printed: [onHost(url)] },
  })),
  {
    label: "prints the URL when no browser can open it",
    env: { T3CODE_THREAD_ID: "thread-1" },
    url: OAUTH_URL,
    thread: "fails" as const,
    hostFails: true,
    expected: { thread: [OAUTH_URL], host: [OAUTH_URL], printed: [nowhere(OAUTH_URL)] },
  },
])("t3 browser open $label", (input) =>
  Effect.gen(function* () {
    const thread: Array<string> = [];
    const host: Array<string> = [];
    yield* openBrowserUrl({
      url: input.url,
      openInThread: (threadId: ThreadId, url) =>
        Effect.gen(function* () {
          expect(threadId).toBe("thread-1");
          thread.push(url);
          if (input.thread === "fails") return yield* Effect.fail("unreachable");
          return input.thread;
        }),
      openOnHost: (url) =>
        Effect.gen(function* () {
          // The host opener must not hand the URL back to this command through $BROWSER.
          const env = yield* HostProcess.Environment;
          expect(Object.keys(env).filter((key) => key.toUpperCase() === "BROWSER")).toEqual([]);
          host.push(url);
          if (input.hostFails) return yield* Effect.fail("no opener");
        }),
    }).pipe(Effect.provideService(HostProcess.Environment, input.env));
    expect({ thread, host, printed: yield* TestConsole.errorLines }).toEqual(input.expected);
  }).pipe(Effect.provide(Layer.fresh(TestConsole.layer))),
);

// Jones: strict thread routing, CLI receipts and the preview HTTP routes they use.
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
