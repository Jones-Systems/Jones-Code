/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as ServerSettings from "../../serverSettings.ts";
import * as TestClock from "effect/testing/TestClock";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as GitHubRest from "@t3tools/source-control-github/server/GitHubRest";
import * as GitHubRequestPolicy from "@t3tools/source-control-github/server/GitHubRequestPolicy";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as PullRequestFilesViewed from "../../persistence/PullRequestFilesViewed.ts";
import * as GitHubPullRequestApi from "@t3tools/source-control-github/server/GitHubPullRequestApi";
import * as GitHubPullRequestProvider from "@t3tools/source-control-github/server/GitHubPullRequestProvider";
import * as PullRequestProviderRegistry from "../../pullRequest/PullRequestProviderRegistry.ts";
import * as PullRequestReadCache from "../../pullRequest/PullRequestReadCache.ts";
import * as PullRequestService from "../../pullRequest/PullRequestService.ts";

// The fixture supplies project reads; its write-side boot dependencies are outside this service test.
vi.mock("../../project/ProjectService.ts", async () => {
  const Context = await import("effect/Context");
  class ProjectService extends Context.Service<
    ProjectService,
    {
      readonly listShells: () => Effect.Effect<ReadonlyArray<OrchestrationProjectShell>>;
    }
  >()("t3/jones/pullRequestCi/PullRequestCiStatus.test/ProjectService") {}
  return { ProjectService };
});

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function project(
  repository: string,
  host = "github.com",
  provider = "github",
): OrchestrationProjectShell {
  return {
    id: `${host}/${repository}` as ProjectId,
    title: repository,
    workspaceRoot: `/workspace/${repository}`,
    repositoryIdentity: {
      canonicalKey: `${host}/${repository}`,
      provider: SourceControlProviderKind.make(provider),
      displayName: repository,
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: `https://${host}/${repository}.git`,
      },
    },
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-04T00:00:00Z",
    updatedAt: "2026-10-04T00:00:00Z",
  };
}
const input = { host: "github.com", organization: "acme" };
function fixture(projects: ReadonlyArray<OrchestrationProjectShell>, supportsCi = true) {
  return Effect.gen(function* () {
    let credential = "credential-a";
    const calls: { endpoint: string; credential: string | undefined }[] = [];
    const provider = yield* GitHubPullRequestProvider.make.pipe(
      Effect.provide(
        Layer.merge(
          Layer.mock(GitHubRequestPolicy.GitHubRequestPolicy)({
            withRepositoryAccount: (_input, effect) => effect,
            // The fixture's current credential, as the real policy reports its fingerprint.
            credentialScope: () => Effect.sync(() => credential),
          }),
          Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi)({
            withVerifiedCredential: (request, use) =>
              Effect.suspend(() =>
                use({
                  accountId: "101",
                  viewer: "test-user",
                  credentialFingerprint: credential,
                }).pipe(
                  Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {
                    host: request.host,
                    token: Redacted.make("fixture-secret"),
                    credentialFingerprint: credential,
                  }),
                  Effect.provideService(SourceControlRateLimit.CredentialScope, credential),
                ),
              ),
          }),
        ),
      ),
    );
    const ci = yield* GitHubPullRequestProvider.makeCiReader.pipe(
      Effect.provideService(GitHubRest.GitHubRest, {
        credential: () => Effect.die("CI reads must use the pinned credential"),
        appCredential: () => Effect.die("CI reads must use the pinned credential"),
        withRepositoryAccount: (_input, effect) => effect,
        rest: (request) =>
          Effect.gen(function* () {
            const pinned = yield* GitHubRequestPolicy.PinnedGitHubCredential;
            const endpoint = request.path;
            calls.push({ endpoint, credential: pinned?.credentialFingerprint });
            const value = endpoint.includes("/runners")
              ? { total_count: 0, runners: [] }
              : { total_count: 0, workflow_runs: [] };
            return {
              status: 200,
              headers: {},
              body: encodeJson(value),
              truncated: false,
              invalidUtf8: false,
            };
          }),
      }),
    );
    const service = yield* PullRequestService.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(
            PullRequestProviderRegistry.PullRequestProviderRegistry,
            PullRequestProviderRegistry.fromProviders(
              [provider],
              new Map(supportsCi ? [[provider.kind, ci]] : []),
            ),
          ),
          Layer.mock(ProjectService.ProjectService)({
            listShells: () => Effect.succeed(projects),
            topologyRevision: Effect.succeed(0),
          }),
          Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
          Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
            resolveLink: () => Effect.undefined,
            get: (kind) =>
              SourceControlProvider.SourceControlProvider.pipe(
                Effect.provide(
                  Layer.mock(SourceControlProvider.SourceControlProvider)({
                    kind,
                    resolveRemoteWebHost: ({ context }) =>
                      Effect.succeed(new URL(context.remoteUrl).hostname),
                  }),
                ),
              ),
          }),
          Layer.mock(PullRequestFilesViewed.PullRequestFilesViewedRepository)({}),
          Layer.mock(PullRequestReadCache.PullRequestReadCache)({}),
          SourceControlRateLimit.layer,
          ServerSettings.layerTest(),
          NodeCrypto.layerSecureRandom,
        ),
      ),
    );
    return {
      service,
      calls,
      changeCredential: () => {
        credential = "credential-b";
      },
    };
  });
}

it.effect("restricts scope to ten configured GitHub repositories and normalizes host/org", () =>
  Effect.gen(function* () {
    const { service, calls } = yield* fixture([
      ...Array.from({ length: 11 }, (_, i) => project(`acme/repo-${i}`)),
      project("other/repo"),
      project("acme/gitlab", "gitlab.com", "gitlab"),
      project("acme/enterprise", "github.example.test"),
      project("acme/repo-1"),
    ]);
    const result = yield* service.ciStatus({ host: "GITHUB.COM", organization: "ACME" });
    assert.equal(result.repositories.length, 10);
    assert.isTrue(result.scopeTruncated);
    assert.equal(result.jobs.state, "partial");
    assert.isTrue(
      calls.every(
        (call) =>
          !call.endpoint.includes("other/") &&
          !call.endpoint.includes("enterprise") &&
          call.credential === "credential-a",
      ),
    );
    assert.isFalse(encodeJson(result).includes("fixture-secret"));
    assert.isFalse(encodeJson(result).includes("credential-a"));
  }),
);

it.effect(
  "does not use GitHub credentials or APIs for an unconfigured scope or mismatched account",
  () =>
    Effect.gen(function* () {
      const { service, calls } = yield* fixture([project("acme/web")]);
      const absent = yield* service.ciStatus({ ...input, organization: "other" });
      const changed = yield* service.ciStatus({ ...input, expectedAccountId: "202" });
      assert.equal(absent.jobs.state, "unavailable");
      assert.equal(changed.jobs.state, "unavailable");
      assert.equal(calls.length, 0);
      assert.equal(changed.accountId, null);
    }),
);

it.effect("coalesces concurrent reads for two minutes and separates credential changes", () =>
  Effect.gen(function* () {
    const { service, calls, changeCredential } = yield* fixture([project("acme/web")]);
    const results = yield* Effect.all([service.ciStatus(input), service.ciStatus(input)], {
      concurrency: 2,
    });
    assert.equal(calls.length, 6);
    assert.deepEqual(results[0], results[1]);
    yield* TestClock.adjust("119 seconds");
    yield* service.ciStatus(input);
    assert.equal(calls.length, 6);
    yield* TestClock.adjust("1 second");
    yield* service.ciStatus(input);
    assert.equal(calls.length, 12);
    changeCredential();
    yield* service.ciStatus(input);
    assert.equal(calls.length, 18);
    assert.equal(calls[17]!.credential, "credential-b");
  }),
);

it.effect("reports CI unavailable when the driver has no CI reader", () =>
  Effect.gen(function* () {
    const { service, calls } = yield* fixture([project("acme/web")], false);
    const result = yield* service.ciStatus(input);
    assert.equal(result.jobs.state, "unavailable");
    assert.equal(result.workflows.state, "unavailable");
    assert.equal(result.runners.state, "unavailable");
    assert.deepEqual(result.repositories, ["acme/web"]);
    assert.equal(calls.length, 0);
  }),
);
