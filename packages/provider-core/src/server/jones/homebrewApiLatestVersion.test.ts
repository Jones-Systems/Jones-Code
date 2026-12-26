import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderLatestVersions from "../ProviderLatestVersions.ts";
import {
  resolveHomebrewProviderMaintenance,
  resolveLatestProviderVersion,
} from "../maintenanceResolver.ts";
import { makeHomebrewLiveVersionLookup } from "./homebrewApiLatestVersion.ts";

const codex = { kind: "cask", name: "codex", prefix: "/opt/homebrew" } as const;
const caskInfo = (version = "0.177.1,local", tap = "homebrew/cask") =>
  JSON.stringify({ formulae: [], casks: [{ tap, version }] });

const lookupCask = (input?: {
  readonly info?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly hostEnv?: NodeJS.ProcessEnv;
}) =>
  makeHomebrewLiveVersionLookup({
    ownership: codex,
    env: input?.env ?? {},
    readLocalInfo: Effect.succeed(input?.info ?? caskInfo()),
  }).pipe(Effect.provideService(HostProcess.Environment, input?.hostEnv ?? {}));

const unexpectedHttp = HttpClient.make(() => Effect.die("Homebrew API should not be queried"));

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "reads the official cask API over stale brew info and shares the result across checks",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "jones-homebrew-version-" });
      const prefix = yield* fs.realPath(temp);
      const bin = path.join(prefix, "bin");
      const brew = path.join(bin, "brew");
      const infoCalls = path.join(prefix, "info-calls");
      yield* fs.makeDirectory(bin);
      yield* fs.writeFileString(
        brew,
        `#!/bin/sh
case "$*" in
  "--prefix") printf '%s\n' "$BREW_TEST_PREFIX" ;;
  "info --json=v2 codex")
    printf 'info\n' >> "$BREW_TEST_PREFIX/info-calls"
    printf '%s\n' "$BREW_TEST_INFO" ;;
  *) exit 1 ;;
esac
`,
      );
      yield* fs.chmod(brew, 0o755);
      const command = path.join(prefix, "Caskroom", "codex", "0.177.1", "codex");
      const capabilities = yield* resolveHomebrewProviderMaintenance(
        { provider: ProviderDriverKind.make("codex"), packageName: "@openai/codex" },
        { ...codex, prefix },
        {
          binaryPath: command,
          resolvedCommandPath: command,
          realCommandPath: command,
          env: { BREW_TEST_PREFIX: prefix, BREW_TEST_INFO: caskInfo() },
          platform: "darwin",
        },
      );
      if (!capabilities?.lookupLatestVersion)
        return yield* Effect.die("Expected brew capabilities");

      let requests = 0;
      const check = resolveLatestProviderVersion(capabilities).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            requests += 1;
            expect(request.url).toBe("https://formulae.brew.sh/api/cask/codex.json");
            expect(request.headers["accept"]).toBe("application/json");
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, Response.json({ version: "0.177.4,live" })),
            );
          }),
        ),
      );
      expect(yield* check).toBe("0.177.4");
      expect(yield* check).toBe("0.177.4");
      expect(requests).toBe(1);
      expect(yield* fs.readFileString(infoCalls)).toBe("info\n");
      expect(yield* capabilities.lookupLatestVersion).toBe("0.177.1");
    }).pipe(
      Effect.provide([NodeServices.layer, ProviderLatestVersions.layer]),
      Effect.provideService(HostProcess.Environment, {}),
    ),
);

it.effect("reads the stable formula version from a provider's configured mirror", () =>
  makeHomebrewLiveVersionLookup({
    ownership: { kind: "formula", name: "codex@1", prefix: "/opt/homebrew" },
    env: { HOMEBREW_API_DOMAIN: " http://mirror.test/brew/api/// " },
    readLocalInfo: Effect.succeed(
      JSON.stringify({ formulae: [{ tap: "homebrew/core", versions: { stable: "1.0.0" } }] }),
    ),
  }).pipe(
    Effect.provideService(HostProcess.Environment, { HOMEBREW_API_DOMAIN: "https://host.test" }),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        expect(request.url).toBe("http://mirror.test/brew/api/formula/codex%401.json");
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, Response.json({ versions: { stable: "1.1.0" } })),
        );
      }),
    ),
    Effect.map((version) => expect(version).toBe("1.1.0")),
  ),
);

it.effect.each([
  { label: "third-party tap", info: caskInfo("0.177.1", "anomalyco/tap") },
  { label: "install API opt-out", env: { HOMEBREW_NO_INSTALL_FROM_API: "1" } },
  { label: "inherited auto-update opt-out", hostEnv: { HOMEBREW_NO_AUTO_UPDATE: "1" } },
  { label: "invalid mirror", env: { HOMEBREW_API_DOMAIN: "not a URL" } },
  { label: "unsupported mirror protocol", env: { HOMEBREW_API_DOMAIN: "ftp://mirror.test" } },
])("uses the local version for $label", (input) =>
  lookupCask(input).pipe(
    Effect.provideService(HttpClient.HttpClient, unexpectedHttp),
    Effect.map((version) => expect(version).toBe("0.177.1")),
  ),
);

it.effect("permits live lookup with the explicit force flag and a blank install API opt-out", () =>
  lookupCask({
    env: { HOMEBREW_FORCE_API_AUTO_UPDATE: "1", HOMEBREW_NO_INSTALL_FROM_API: " " },
    hostEnv: { HOMEBREW_NO_AUTO_UPDATE: "1", HOMEBREW_NO_INSTALL_FROM_API: "1" },
  }).pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ version: "0.177.4" }))),
      ),
    ),
    Effect.map((version) => expect(version).toBe("0.177.4")),
  ),
);

it.effect("leaves an unversioned cask unversioned", () =>
  lookupCask({ info: caskInfo(" latest ,rolling") }).pipe(
    Effect.provideService(HttpClient.HttpClient, unexpectedHttp),
    Effect.map((version) => expect(version).toBeNull()),
  ),
);

it.effect("uses the local version after a transport failure", () =>
  lookupCask().pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, description: "offline" }),
          }),
        ),
      ),
    ),
    Effect.map((version) => expect(version).toBe("0.177.1")),
  ),
);

it.effect.each([
  { label: "404", status: 404, body: '{"version":"0.177.4"}' },
  { label: "malformed JSON", status: 200, body: "{" },
  { label: "invalid version", status: 200, body: '{"version":123}' },
  { label: "unversioned response", status: 200, body: '{"version":"latest,rolling"}' },
])("uses the local version after a $label API response", ({ status, body }) =>
  lookupCask().pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, { status }))),
      ),
    ),
    Effect.map((version) => expect(version).toBe("0.177.1")),
  ),
);

it.effect("uses the local version when the API response body stalls for four seconds", () =>
  Effect.gen(function* () {
    const fiber = yield* lookupCask().pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response(new ReadableStream()))),
        ),
      ),
      Effect.forkChild,
    );
    yield* TestClock.adjust("4 seconds");
    expect(yield* Fiber.join(fiber)).toBe("0.177.1");
  }),
);
