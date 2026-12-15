import { generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { ISSUER } from "../vendor/vite-plus-remote-cache-cloudflare/src/auth.ts";
import type { Scope } from "../vendor/vite-plus-remote-cache-cloudflare/src/database.ts";
import { authorizeCacheWrite, authorizeTelemetry } from "../src/telemetryAuth.ts";
import {
  makeWriterPolicy,
  parseWriterWorkflowRefs,
  scopeMatchesPolicy,
  workflowRefsKey,
} from "./writerPolicy.ts";

const endpoint = "https://jones-task-cache.example.workers.dev/projects/t3code";
const workflow = "Jones-Systems/Jones-Code/.github/workflows/ci.yml@refs/heads/main";
const policy = makeWriterPolicy(workflow);
const scope: Scope = {
  scope_id: "t3code",
  endpoint,
  repository_id: "1394424242",
  repository_owner_id: "320115260",
  branch: "refs/heads/main",
  policy_version: 1,
  writes_enabled: 1,
  pull_requests: 0,
};
const { publicKey, privateKey } = await generateKeyPair("RS256");
const keys = async () => publicKey;

const claims = {
  repository_id: "1394424242",
  repository_owner_id: "320115260",
  repository_visibility: "public",
  event_name: "push",
  ref: "refs/heads/main",
  ref_type: "branch",
  workflow_ref: workflow,
  actor: "maria",
  sha: "abc",
};

// A fixed clock: the vendored verifier and jose both read Date, which is faked below.
const now = 1_800_000_000;
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now * 1000);
});
afterAll(() => vi.useRealTimers());

async function bearer(
  overrides: Record<string, unknown> = {},
  audience: string = endpoint,
): Promise<Request> {
  const token = await new SignJWT({ ...claims, ...overrides })
    .setProtectedHeader({ alg: "RS256", kid: "test" })
    .setIssuer(ISSUER)
    .setAudience(audience)
    .setIssuedAt(now)
    .setNotBefore(now)
    .setExpirationTime(now + 600)
    .sign(privateKey);
  return new Request(endpoint, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
}

const denied = { status: 403 };

describe("strict Jones cache writes", () => {
  it("accepts a main-branch push from an allowlisted workflow", async () => {
    expect(await authorizeCacheWrite(await bearer(), scope, keys, policy)).toMatchObject({
      repository_id: "1394424242",
      event_name: "push",
      workflow_ref: workflow,
    });
  });

  it("denies pull requests, even when the scope row opts into them", async () => {
    const pullRequest = await bearer({
      event_name: "pull_request",
      ref: "refs/pull/42/merge",
      base_ref: "main",
    });
    await expect(authorizeCacheWrite(pullRequest, scope, keys, policy)).rejects.toMatchObject(
      denied,
    );
    await expect(
      authorizeCacheWrite(pullRequest, { ...scope, pull_requests: 1 }, keys, policy),
    ).rejects.toMatchObject(denied);
    // The upstream path would have accepted this exact token against a pull_requests = 1 scope.
    expect(
      await authorizeCacheWrite(pullRequest, { ...scope, pull_requests: 1 }, keys),
    ).toMatchObject({ event_name: "pull_request" });
  });

  it("denies a scope row that drifted away from the pinned repository", async () => {
    for (const drift of [
      { pull_requests: 1 },
      { repository_id: "1" },
      { repository_owner_id: "2" },
      { branch: "refs/heads/dev" },
      { endpoint: "https://ci-reader:secret@jones-task-cache.example.workers.dev/projects/t3code" },
      { endpoint: `${endpoint}/` },
    ])
      await expect(
        authorizeCacheWrite(await bearer(), { ...scope, ...drift }, keys, policy),
      ).rejects.toMatchObject(denied);
  });

  it("requires the exact repository, owner, ref and public visibility", async () => {
    for (const override of [
      { repository_id: "1" },
      { repository_owner_id: "2" },
      { ref: "refs/heads/dev" },
      { ref: "refs/tags/v1" },
      { ref_type: "tag" },
      { repository_visibility: "private" },
    ])
      await expect(
        authorizeCacheWrite(await bearer(override), scope, keys, policy),
      ).rejects.toMatchObject(denied);
  });

  it("requires a workflow_ref from the explicit allowlist", async () => {
    for (const workflow_ref of [
      "Jones-Systems/Jones-Code/.github/workflows/other.yml@refs/heads/main",
      "Jones-Systems/Jones-Code/.github/workflows/ci.yml@refs/heads/feature",
      "attacker/Jones-Code/.github/workflows/ci.yml@refs/heads/main",
      "",
      undefined,
    ])
      await expect(
        authorizeCacheWrite(await bearer({ workflow_ref }), scope, keys, policy),
      ).rejects.toMatchObject(denied);
    const wider = makeWriterPolicy(
      `${workflow}, Jones-Systems/Jones-Code/.github/workflows/release.yml@refs/heads/main`,
    );
    expect(
      await authorizeCacheWrite(
        await bearer({
          workflow_ref: "Jones-Systems/Jones-Code/.github/workflows/release.yml@refs/heads/main",
        }),
        scope,
        keys,
        wider,
      ),
    ).toMatchObject({ event_name: "push" });
  });

  it("requires the clean endpoint as the exact audience, never a credential-bearing one", async () => {
    for (const audience of [
      "https://ci-reader:secret@jones-task-cache.example.workers.dev/projects/t3code",
      "https://jones-task-cache.example.workers.dev/projects/t3code/",
      "https://other.example/projects/t3code",
    ])
      await expect(
        authorizeCacheWrite(await bearer({}, audience), scope, keys, policy),
      ).rejects.toMatchObject(denied);
  });

  it("rejects requests that carry no OIDC token, including a read-token header", async () => {
    const readerOnly = new Request(endpoint, {
      method: "POST",
      headers: { "x-jones-task-cache-read-token": "r".repeat(40) },
    });
    await expect(authorizeCacheWrite(readerOnly, scope, keys, policy)).rejects.toMatchObject({
      status: 401,
    });
  });

  it("denies when the deployment or scope has writes disabled", async () => {
    await expect(
      authorizeCacheWrite(await bearer(), { ...scope, writes_enabled: 0 }, keys, policy),
    ).rejects.toMatchObject(denied);
  });

  it("ignores the read-token header when an OIDC token is also present", async () => {
    const request = await bearer({ workflow_ref: "x" });
    request.headers.set("x-jones-task-cache-read-token", "r".repeat(40));
    await expect(authorizeCacheWrite(request, scope, keys, policy)).rejects.toMatchObject(denied);
  });
});

describe("Jones telemetry", () => {
  it("accepts a main-branch push from an allowlisted workflow with the exact clean audience", async () => {
    expect(await authorizeTelemetry(await bearer(), scope, keys, policy)).toBe("github/maria");
    await expect(
      authorizeTelemetry(
        await bearer(
          {},
          "https://ci-reader:secret@jones-task-cache.example.workers.dev/projects/t3code",
        ),
        scope,
        keys,
        policy,
      ),
    ).rejects.toMatchObject(denied);
    await expect(
      authorizeTelemetry(await bearer(), { ...scope, repository_id: "1" }, keys, policy),
    ).rejects.toMatchObject(denied);
  });

  it("denies pull requests even with the allowlisted workflow and exact audience", async () => {
    const pullRequest = await bearer({
      event_name: "pull_request",
      ref: "refs/pull/42/merge",
      base_ref: "main",
    });
    await expect(authorizeTelemetry(pullRequest, scope, keys, policy)).rejects.toMatchObject(
      denied,
    );
  });

  it("denies main-branch pushes from outside the allowlist", async () => {
    const unlisted = await bearer({
      workflow_ref: "Jones-Systems/Jones-Code/.github/workflows/other.yml@refs/heads/main",
    });
    await expect(authorizeTelemetry(unlisted, scope, keys, policy)).rejects.toMatchObject(denied);
  });

  it("denies telemetry when the scope enables PRs or disables writes", async () => {
    for (const drift of [{ pull_requests: 1 }, { writes_enabled: 0 }])
      await expect(
        authorizeTelemetry(await bearer(), { ...scope, ...drift }, keys, policy),
      ).rejects.toMatchObject(denied);
  });
});

describe("writer policy", () => {
  it("parses an explicit list of canonical main-branch workflows", () => {
    expect(parseWriterWorkflowRefs(`${workflow}\n${workflow}, ${workflow}`)).toEqual([workflow]);
    expect(policy).toEqual({
      repositoryId: "1394424242",
      repositoryOwnerId: "320115260",
      branch: "refs/heads/main",
      workflowRefs: [workflow],
    });
  });

  it("rejects empty, foreign, branch-qualified or malformed workflow references", () => {
    for (const bad of [
      "",
      "  ,  ",
      "Jones-Systems/Jones-Code/.github/workflows/ci.yml",
      "Jones-Systems/Jones-Code/.github/workflows/ci.yml@refs/heads/dev",
      "Jones-Systems/Jones-Code/.github/workflows/ci.yml@refs/pull/1/merge",
      "Jones-Systems/Other/.github/workflows/ci.yml@refs/heads/main",
      "Jones-Systems/Jones-Code/.github/actions/ci.yml@refs/heads/main",
      "Jones-Systems/Jones-Code/.github/workflows/../ci.yml@refs/heads/main",
      "Jones-Systems/Jones-Code/.github/workflows/ci.yml@refs/heads/main*",
    ])
      expect(() => parseWriterWorkflowRefs(bad), JSON.stringify(bad)).toThrow(workflowRefsKey);
  });

  it("matches only the pinned scope", () => {
    expect(scopeMatchesPolicy(scope, policy)).toBe(true);
    expect(scopeMatchesPolicy({ ...scope, pull_requests: 1 }, policy)).toBe(false);
    expect(scopeMatchesPolicy({ ...scope, endpoint: "http://x/projects/t3code" }, policy)).toBe(
      false,
    );
  });
});
