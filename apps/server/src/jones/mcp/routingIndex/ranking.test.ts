import { ProjectId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { rankThreads, type RoutingCandidate } from "./ranking.ts";

const thread = (id: string, fields: Partial<RoutingCandidate> = {}): RoutingCandidate => ({
  threadId: ThreadId.make(id),
  projectId: ProjectId.make("project-1"),
  projectTitle: null,
  title: id,
  branch: null,
  updatedAt: "2026-12-18T12:00:00.000Z",
  workstreamName: null,
  workstreamId: null,
  workstreamDescription: null,
  lastNonTrivialOwnerExcerpt: null,
  ...fields,
});

it("scores NFKC matches across fields and keeps reasons bounded", () => {
  const rows = [
    thread("recent", { updatedAt: "2026-12-19T12:00:00.000Z" }),
    thread("excerpt", { lastNonTrivialOwnerExcerpt: "The routing index is ready" }),
    thread("desc", { workstreamDescription: "Engine for the index routing work" }),
    thread("prefix", { title: "Improve routing index now" }),
    thread("workstream", { workstreamName: "Routing Index" }),
    thread("project", { projectTitle: "routing index" }),
    thread("branch", { branch: "ROUTING INDEX" }),
    thread("exact", { title: "Ｒｏｕｔｉｎｇ Index" }),
  ];
  const compact = (includeAll: boolean) =>
    rankThreads(rows, { query: " routing  Index ", includeAll }).page.map(
      ({ candidate, matchReason }) => [candidate.threadId, matchReason],
    );
  expect(compact(true)).toEqual([
    ["exact", "exact_title"],
    ["branch", "branch"],
    ["project", "project"],
    ["workstream", "workstream"],
    ["prefix", "title"],
    ["desc", "description"],
    ["excerpt", "owner_excerpt"],
    ["recent", "recent"],
  ]);
  expect(compact(false)).toHaveLength(7);
});

it("sorts by recency and then ascending id with or without a query", () => {
  const rows = [
    thread("z", { title: "Title" }),
    thread("a", { title: "Title" }),
    thread("b", { title: "Title", updatedAt: "2026-12-19T12:00:00.000Z" }),
  ];
  for (const query of ["Title", " "]) {
    const result = rankThreads(rows, { query, limit: 2 });
    expect(result.truncated).toBe(true);
    expect(result.page.map(({ candidate }) => candidate.threadId)).toEqual(["b", "a"]);
  }
});
