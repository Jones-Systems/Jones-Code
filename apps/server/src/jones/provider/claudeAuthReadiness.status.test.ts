import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ClaudeSettings } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import { checkClaudeProviderStatus } from "../../provider/ClaudeProvider.ts";
import { makeClaudeAuthReadiness, RetryProviderAuthOnRefresh } from "./claudeAuthReadiness.ts";

const SIGN_IN = "Claude could not authenticate. Run `claude auth login`.";
const settings = Schema.decodeSync(ClaudeSettings)({});
const encoder = new TextEncoder();

// Only `claude --version` runs; the initialization probe is supplied directly.
const layerVersionOnlySpawner = Layer.succeed(
  ChildProcessSpawner.ChildProcessSpawner,
  ChildProcessSpawner.make(() =>
    Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: Effect.succeed({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(0),
        }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(encoder.encode("2.1.332\n")),
        stderr: Stream.make(encoder.encode("")),
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    ),
  ),
);

const providers = Layer.mergeAll(
  NodeServices.layer,
  // A login shell that prints nothing, so the check never takes PATH from the developer's profile.
  Layer.effect(
    HostProcess.Environment,
    Effect.sync(() => ({ ...process.env, SHELL: "/usr/bin/true" })),
  ),
  // An empty home, so the developer's own Claude settings never reach the check.
  Layer.effect(
    HostProcess.HomeDirectory,
    Effect.gen(function* () {
      return yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    }),
  ).pipe(Layer.provide(NodeServices.layer)),
  // Last, so it replaces the real spawner NodeServices brings.
  layerVersionOnlySpawner,
);

// What the CLI's initialization reports. A signed-in CLI says so whether or not the API still
// accepts the credentials, which is why a failed turn has to say so instead.
const capabilities = (account: {
  readonly email?: string;
  readonly tokenSource: string;
  readonly subscriptionType?: string;
}) =>
  Effect.succeed({
    email: account.email,
    subscriptionType: account.subscriptionType,
    tokenSource: account.tokenSource,
    apiKeySource: account.tokenSource === "none" ? "none" : undefined,
    apiProvider: "firstParty",
    slashCommands: [],
  });
const signedIn = (email = "jace@example.com") =>
  capabilities({ email, subscriptionType: "max", tokenSource: "claude.ai" });
const signedOut = capabilities({ tokenSource: "none" });

const check = (
  readiness: Effect.Success<ReturnType<typeof makeClaudeAuthReadiness>>,
  probe: Effect.Effect<Effect.Success<ReturnType<typeof signedIn>> | undefined> = signedIn(),
) =>
  Effect.gen(function* () {
    const authProbe = yield* readiness.prepareProbe;
    return yield* checkClaudeProviderStatus(
      settings,
      () => probe,
      { ANTHROPIC_BASE_URL: "" },
      undefined,
      undefined,
      undefined,
      undefined,
      authProbe.activeFailure,
    );
  });

describe("Claude readiness after an authentication failure", () => {
  it.effect("moves a ready instance to unauthenticated when its turn fails on authentication", () =>
    Effect.gen(function* () {
      const readiness = yield* makeClaudeAuthReadiness({ recheck: Effect.void });
      const before = yield* check(readiness);
      assert.equal(before.status, "ready");
      assert.equal(before.auth.status, "authenticated");

      yield* readiness.report({ _tag: "failed", message: SIGN_IN });
      const after = yield* check(readiness);
      assert.equal(after.status, "error");
      assert.equal(after.auth.status, "unauthenticated");
      assert.equal(after.message, SIGN_IN);
    }).pipe(Effect.scoped, Effect.provide(providers)),
  );

  it.effect("stays ready through failures that say nothing about the credentials", () =>
    Effect.gen(function* () {
      // A rate limit, an overloaded API, a network failure, an ordinary turn error or a stop never
      // reports an outcome to the readiness, so it has nothing to override the probe with.
      const readiness = yield* makeClaudeAuthReadiness({ recheck: Effect.void });
      const status = yield* check(readiness);
      assert.equal(status.status, "ready");
      assert.equal(status.auth.status, "authenticated");
    }).pipe(Effect.scoped, Effect.provide(providers)),
  );

  it.effect("recovers when a later turn succeeds", () =>
    Effect.gen(function* () {
      const readiness = yield* makeClaudeAuthReadiness({ recheck: Effect.void });
      yield* readiness.report({ _tag: "failed", message: SIGN_IN });
      assert.equal((yield* check(readiness)).status, "error");
      yield* readiness.report({ _tag: "verified" });
      assert.equal((yield* check(readiness)).status, "ready");
    }).pipe(Effect.scoped, Effect.provide(providers)),
  );

  it.effect("recovers after a same-account sign-in and explicit Settings refresh", () =>
    Effect.gen(function* () {
      const readiness = yield* makeClaudeAuthReadiness({ recheck: Effect.void });
      const initial = yield* check(readiness);
      assert.equal(initial.status, "ready");

      yield* readiness.report({ _tag: "failed", message: SIGN_IN });
      const failed = yield* check(readiness);
      assert.equal(failed.status, "error");
      assert.equal(failed.auth.status, "unauthenticated");
      assert.equal((yield* check(readiness)).auth.status, "unauthenticated");

      const refreshed = yield* check(readiness).pipe(
        Effect.provideService(RetryProviderAuthOnRefresh, true),
      );
      assert.equal(refreshed.status, "ready");
      assert.equal(refreshed.auth.status, "authenticated");
      assert.equal(refreshed.auth.email, initial.auth.email);
      assert.equal((yield* check(readiness)).status, "ready");

      yield* readiness.report({ _tag: "failed", message: SIGN_IN });
      assert.equal((yield* check(readiness)).auth.status, "unauthenticated");
    }).pipe(Effect.scoped, Effect.provide(providers)),
  );

  it.effect("preserves failure evidence when a refresh has no account observation", () =>
    Effect.gen(function* () {
      const readiness = yield* makeClaudeAuthReadiness({ recheck: Effect.void });
      yield* readiness.report({ _tag: "failed", message: SIGN_IN });
      assert.equal((yield* check(readiness)).status, "error");

      const refreshed = yield* check(readiness, Effect.undefined).pipe(
        Effect.provideService(RetryProviderAuthOnRefresh, true),
      );
      assert.equal(refreshed.auth.status, "unknown");
      assert.equal((yield* check(readiness)).auth.status, "unauthenticated");
    }).pipe(Effect.scoped, Effect.provide(providers)),
  );

  it.effect("preserves an authentication failure reported during a refresh", () =>
    Effect.gen(function* () {
      const readiness = yield* makeClaudeAuthReadiness({ recheck: Effect.void });
      const report = readiness.report({ _tag: "failed", message: SIGN_IN });
      yield* report;
      assert.equal((yield* check(readiness)).status, "error");

      const refreshed = yield* check(readiness, report.pipe(Effect.andThen(signedIn()))).pipe(
        Effect.provideService(RetryProviderAuthOnRefresh, true),
      );
      assert.equal(refreshed.status, "error");
      assert.equal(refreshed.auth.status, "unauthenticated");
    }).pipe(Effect.scoped, Effect.provide(providers)),
  );

  it.effect("recovers when the user signs in as another account", () =>
    Effect.gen(function* () {
      const readiness = yield* makeClaudeAuthReadiness({ recheck: Effect.void });
      yield* readiness.report({ _tag: "failed", message: SIGN_IN });
      assert.equal((yield* check(readiness)).status, "error");
      const other = yield* check(readiness, signedIn("other@example.com"));
      assert.equal(other.status, "ready");
      assert.equal(other.auth.email, "other@example.com");
    }).pipe(Effect.scoped, Effect.provide(providers)),
  );

  it.effect("leaves a signed-out CLI to the existing signed-out report and ends the failure", () =>
    Effect.gen(function* () {
      const readiness = yield* makeClaudeAuthReadiness({ recheck: Effect.void });
      yield* readiness.report({ _tag: "failed", message: SIGN_IN });
      const loggedOut = yield* check(readiness, signedOut);
      assert.equal(loggedOut.status, "error");
      assert.equal(loggedOut.auth.status, "unauthenticated");
      assert.notEqual(loggedOut.message, SIGN_IN);
      // The credentials the failure described are gone, so signing in again starts clean.
      assert.equal((yield* check(readiness)).status, "ready");
    }).pipe(Effect.scoped, Effect.provide(providers)),
  );
});
