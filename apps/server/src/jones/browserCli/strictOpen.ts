import { isManagedProfileId } from "@t3tools/contracts/jones/browserProfiles";
import { AuthOrchestrationReadScope, AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  EnvironmentPreviewOpenUrl,
  type EnvironmentPreviewOpenRequest,
} from "@t3tools/contracts/environmentHttp";
import type {
  PreviewCliOpenReceipt,
  PreviewCliStatusResult,
} from "@t3tools/contracts/jones/browserHandoff";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as GlobalFlag from "effect/cli/GlobalFlag";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../config.ts";
import { AGENT_THREAD_ENV } from "../../preview/PortScanner.ts";
import { readLiveServerRuntimeState } from "../../serverRuntimeState.ts";
import { type CliAuthLocationFlags, resolveCliAuthConfig } from "../../cli/config.ts";
import { serverClient, type ServerClient } from "../../cli/runningServer.ts";

type Failure = { outcome: "failed" | "unknown"; message: string };
type OpenResult = Failure | ({ outcome: "opened" } & PreviewCliOpenReceipt);
const failed = (message: string): Failure => ({ outcome: "failed", message });
const unknown: Failure = {
  outcome: "unknown",
  message:
    "The server may have opened the page. Check t3 browser tabs for this thread before retrying.",
};

const managedChoice = failed(
  "Choose Managed Chrome from the browser profile menu. The CLI opens ordinary profiles only.",
);
const isUrl = Schema.is(EnvironmentPreviewOpenUrl);
const isThread = Schema.is(ThreadId);

/** Never interpolate the URL or an HTTP/client error. Both may contain sign-in tokens. */
export const strictOpen = Effect.fn("BrowserCli.open")(function* <E, R, E2, R2>(options: {
  readonly url: string;
  readonly thread?: string | undefined;
  readonly profile?: string | undefined;
  readonly strict: boolean;
  readonly system: boolean;
  readonly openInThread: (
    input: EnvironmentPreviewOpenRequest,
  ) => Effect.Effect<PreviewCliOpenReceipt, E, R>;
  readonly openOnHost: (url: string) => Effect.Effect<void, E2, R2>;
}): Effect.fn.Return<OpenResult, never, R | R2> {
  const env = yield* HostProcess.Environment;
  const thread = (options.thread ?? env[AGENT_THREAD_ENV])?.trim();
  const profileId = options.profile?.trim();
  if (options.profile !== undefined && (!profileId || profileId.length > 64 || options.system))
    return failed("Choose a browser profile by name or ID without --system.");
  if (options.system || (thread === undefined && !options.strict && !profileId)) {
    // xdg-open honors BROWSER, which points right back at this command.
    const hostEnv = Object.fromEntries(
      Object.entries(env).filter(([key]) => key.toUpperCase() !== "BROWSER"),
    );
    return yield* options.openOnHost(options.url).pipe(
      Effect.provideService(HostProcess.Environment, hostEnv),
      Effect.match({
        onFailure: () => failed("The host browser could not be opened."),
        onSuccess: () => ({ outcome: "opened" as const, target: "system" as const }),
      }),
    );
  }
  if (!isThread(thread)) return failed("Specify a thread with --thread or run from its terminal.");
  if (!isUrl(options.url))
    return failed("The thread browser requires an absolute HTTP or HTTPS URL.");
  const result = yield* options
    .openInThread({ url: options.url, threadId: thread, ...(profileId ? { profileId } : {}) })
    .pipe(
      Effect.timeout("30 seconds"),
      Effect.catchTags({ TimeoutError: () => Effect.succeed(unknown) }),
      Effect.catch((error) =>
        Effect.succeed(
          error === managedChoice
            ? managedChoice
            : failed(
                "Could not open the page in this thread. Check t3 browser status and t3 browser profiles.",
              ),
        ),
      ),
    );
  if ("outcome" in result) return result;
  if (result.target === "system")
    return failed(
      "The app is set to open links on the host. Pass --system to use that browser explicitly.",
    );
  if (result.threadId !== undefined && result.threadId !== thread) return unknown;
  if (
    profileId &&
    result.profileId !== profileId &&
    result.profileName?.toLowerCase() !== profileId.toLowerCase()
  )
    return unknown;
  return { ...result, outcome: "opened" as const };
});

const withBrowserClient = Effect.fn("BrowserCli.request")(function* <A, E, R>(
  flags: CliAuthLocationFlags,
  readOnly: boolean,
  send: (client: ServerClient) => Effect.Effect<A, E, R>,
) {
  const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
    quietLogs: true,
    prepareDirectories: false,
  });
  const runtime = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath).pipe(
    Effect.provideService(References.MinimumLogLevel, "Error"),
  );
  if (Option.isNone(runtime)) return yield* Effect.fail(failed("The server is not running."));
  return yield* serverClient(
    runtime.value.origin,
    readOnly ? [AuthOrchestrationReadScope] : [AuthPreviewOperateScope],
  ).pipe(
    Effect.flatMap(send),
    Effect.scoped,
    Effect.provideService(References.MinimumLogLevel, "Error"),
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
      ),
    ),
  );
});

export const openInThread = Effect.fn("BrowserCli.openInThread")(function* (
  flags: CliAuthLocationFlags,
  payload: EnvironmentPreviewOpenRequest,
) {
  if (payload.profileId === undefined) {
    return yield* withBrowserClient(flags, false, (client) =>
      client.preview.open({ headers: {}, payload }),
    );
  }
  // A pre-handoff server can silently strip an unknown profile field.
  // Require the read endpoint and a unique match before sending any URL.
  const requested = payload.profileId;
  const { profiles } = yield* withBrowserClient(flags, true, (client) =>
    client.preview.status({ headers: {}, query: {} }),
  );
  const byId = profiles.find((p) => p.id === requested);
  if (!byId && isManagedProfileId(requested)) return yield* Effect.fail(managedChoice);
  const names = profiles.filter((p) => p.name.toLowerCase() === requested.toLowerCase());
  const profile = byId ?? (names.length === 1 ? names[0] : undefined);
  if (!profile) return yield* Effect.fail(failed("Check the profile ID with t3 browser profiles."));
  return yield* withBrowserClient(flags, false, (client) =>
    client.preview.open({ headers: {}, payload: { ...payload, profileId: profile.id } }),
  );
});

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export const printOpen = Effect.fn("BrowserCli.printOpen")(function* (
  result: OpenResult,
  json: boolean,
) {
  if (json) yield* Console.log(encode(result));
  else if (result.outcome === "opened") {
    yield* Console.error(
      result.target === "system"
        ? "Opened in the host browser."
        : ["Opened in the thread browser", result.tabId, result.profileName, result.engineLabel]
            .filter(Boolean)
            .join(" · "),
    );
  } else yield* Console.error(result.message);
  if (result.outcome !== "opened") process.exitCode = 1;
});

export const inspectBrowser = Effect.fn("BrowserCli.inspect")(function* (
  command: "tabs" | "status" | "profiles",
  flags: CliAuthLocationFlags,
  json: boolean,
  explicit?: string,
) {
  const thread = (explicit ?? (yield* HostProcess.Environment)[AGENT_THREAD_ENV])?.trim();
  if (command !== "profiles" && !isThread(thread))
    return yield* printOpen(
      failed("Specify a thread with --thread or run from its terminal."),
      json,
    );
  const query = command !== "profiles" && isThread(thread) ? { threadId: thread } : {};
  const status: PreviewCliStatusResult | undefined = yield* withBrowserClient(
    flags,
    true,
    (client) => client.preview.status({ headers: {}, query }),
  ).pipe(
    Effect.timeout("30 seconds"),
    Effect.orElseSucceed(() => undefined),
  );
  if (!status)
    return yield* printOpen(
      failed(
        "The server did not return browser status. Check that it is running and supports this command.",
      ),
      json,
    );
  const { environmentId, threadId, tabs, profiles, defaultProfileId } = status;
  if (json)
    return yield* Console.log(
      encode(
        command === "profiles"
          ? { environmentId, profiles, defaultProfileId }
          : command === "tabs"
            ? { environmentId, threadId, tabs }
            : status,
      ),
    );
  if (command === "profiles") {
    return yield* Console.log(
      profiles
        .map(({ id, name }) =>
          [id, name, id === defaultProfileId ? "(default)" : ""].join(" ").trim(),
        )
        .join("\n"),
    );
  }
  if (command === "status") yield* Console.log([environmentId, threadId].join(" · "));
  yield* Console.log(
    tabs
      .map((tab) =>
        [
          tab.tabId,
          tab.profileName,
          tab.engine?.label,
          tab.owner,
          tab.privateSignIn ? "private sign-in" : tab.loading ? "loading" : tab.phase,
          tab.handoffOutcome,
        ]
          .filter(Boolean)
          .join(" · "),
      )
      .join("\n") || "No browser tabs.",
  );
});
