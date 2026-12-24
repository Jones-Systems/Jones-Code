import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  canonicalRequestJson,
  clientLaunchDigest,
  clientLaunchIds,
} from "./ClientLaunchIdentity.ts";

it("uses RFC 8785 ordering, numbers and escaping", () => {
  expect(
    canonicalRequestJson({
      numbers: [Number("333333333.33333329"), 1e30, 4.5, 2e-3, 1e-27],
      string: '€$\u000f\nA\'B"\\"/',
      literals: [null, true, false],
    }),
  ).toBe(
    '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\\u000f\\nA\'B\\"\\\\\\"/"}',
  );
  expect(canonicalRequestJson({ "€": 1, "\r": 2, "😀": 3, "1": 4, ö: 5, "\u0080": 6, דּ: 7 })).toBe(
    '{"\\r":2,"1":4,"\u0080":6,"ö":5,"€":1,"😀":3,"דּ":7}',
  );
  for (const value of [NaN, Infinity, "\ud800", { a: undefined }])
    expect(() => canonicalRequestJson(value)).toThrow();
});
it("isolates namespaces without exposing them and excludes resolved defaults", () => {
  const first = clientLaunchIds("synthetic-private-namespace", "request");
  expect(first.commandId).toMatch(/^mcp-launch:v1:[0-9a-f]{64}$/);
  expect(first.commandId).toBe(
    "mcp-launch:v1:f943db547b2bf6ac74bfd02e63a5a49ddb90a9ca45e565fa36d0d8a2080bda2a",
  );
  expect(first.commandId).toHaveLength(78);
  expect(JSON.stringify(first)).not.toContain("synthetic-private-namespace");
  expect(first.threadId).toBe(first.messageId);
  expect(first).not.toEqual(clientLaunchIds("other", "request"));
  const project = ProjectId.make("project");
  expect(clientLaunchDigest({ clientRequestId: "golden", title: "hi" }, project)).toBe(
    "121b672d3bb6456c7b9e494c2b246db3aa0f133ccaccb56e1d0b43ea6f20670d",
  );
  expect(clientLaunchDigest({ clientRequestId: "a", title: " hi " }, project)).toBe(
    clientLaunchDigest(
      { clientRequestId: "b", title: "hi", workspaceStrategy: { type: "root" } },
      project,
    ),
  );
  expect(clientLaunchDigest({ clientRequestId: "a", title: "hi", message: "" }, project)).not.toBe(
    clientLaunchDigest({ clientRequestId: "a", title: "hi" }, project),
  );
});

it("distinguishes auto source choices in client launch request identity", () => {
  const projectId = ProjectId.make("project");
  const request = { clientRequestId: "auto", title: "Inspect source" };
  const auto = clientLaunchDigest({ ...request, workspaceStrategy: { type: "auto" } }, projectId);
  expect(auto).toBe(
    clientLaunchDigest(
      { ...request, workspaceStrategy: { type: "auto", branch: undefined, baseRef: undefined } },
      projectId,
    ),
  );
  expect(auto).not.toBe(
    clientLaunchDigest({ ...request, workspaceStrategy: { type: "root" } }, projectId),
  );
  expect(auto).not.toBe(
    clientLaunchDigest({ ...request, workspaceStrategy: { type: "worktree" } }, projectId),
  );
  expect(auto).not.toBe(
    clientLaunchDigest(
      { ...request, workspaceStrategy: { type: "auto", baseRef: "main" } },
      projectId,
    ),
  );
  expect(auto).not.toBe(
    clientLaunchDigest(
      { ...request, workspaceStrategy: { type: "auto", branch: "work/source" } },
      projectId,
    ),
  );
});

it("binds new launch choices without changing legacy request digests", () => {
  const projectId = ProjectId.make("project");
  const request = { clientRequestId: "launch-key", title: "Inspect source", message: "Inspect it" };
  const digest = clientLaunchDigest(request, projectId);
  expect(clientLaunchDigest({ ...request, generateTitle: false }, projectId)).toBe(digest);
  expect(clientLaunchDigest({ ...request, generateTitle: true }, projectId)).not.toBe(digest);
  expect(clientLaunchDigest({ ...request, outputSchema: { type: "object" } }, projectId)).not.toBe(
    digest,
  );
  const worktree = { ...request, workspaceStrategy: { type: "worktree" as const } };
  expect(
    clientLaunchDigest(
      { ...worktree, workspaceStrategy: { type: "worktree", repositories: [] } },
      projectId,
    ),
  ).not.toBe(clientLaunchDigest(worktree, projectId));
});

it("preserves a legacy concrete digest and binds Auto to its requested representative", () => {
  const projectId = ProjectId.make("project");
  const concrete = {
    clientRequestId: "key",
    title: "hi",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
  };
  const explicit = clientLaunchDigest(concrete, projectId);
  expect(explicit).toBe("2eb4b54a8e10c64118a1a09ca815d1a2cb15c97edb00941b7479e800bd7defd8");
  expect(clientLaunchDigest({ ...concrete, accountRouting: undefined }, projectId)).toBe(explicit);
  const auto = { ...concrete, accountRouting: { mode: "auto" as const } };
  expect(clientLaunchDigest(auto, projectId)).not.toBe(explicit);
  expect(
    clientLaunchDigest(
      {
        ...auto,
        modelSelection: { ...auto.modelSelection, instanceId: ProviderInstanceId.make("codex-2") },
      },
      projectId,
    ),
  ).not.toBe(clientLaunchDigest(auto, projectId));
});
