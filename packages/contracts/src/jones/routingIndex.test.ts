import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { RoutingIndexInput, RoutingIndexResult } from "./routingIndex.ts";

it("bounds routing query and page inputs and requires an ISO date-time filter", () => {
  const decode = Schema.decodeUnknownSync(RoutingIndexInput);
  expect(decode({})).toEqual({});
  expect(decode({ limit: 50, updatedSince: "2026-12-19T11:03:00-05:00" }).limit).toBe(50);
  for (const input of [
    { limit: 0 },
    { limit: 51 },
    { limit: 2.5 },
    { query: "x".repeat(513) },
    { updatedSince: "2026-12-19" },
    { updatedSince: "yesterday" },
  ])
    expect(() => decode(input)).toThrow();
});

const decodeResult = Schema.decodeUnknownSync(RoutingIndexResult);

it("reads the answer of a server that never searches settled threads", () => {
  const older = {
    threads: [
      {
        threadId: "thread-1",
        projectId: "project-1",
        projectTitle: null,
        title: "Garden planner",
        branch: null,
        workstreamId: null,
        workstreamName: null,
        createdAt: "2026-12-19T10:00:00.000Z",
        updatedAt: "2026-12-19T10:00:00.000Z",
        status: "completed",
        lastNonTrivialOwnerExcerpt: null,
        matchReason: "title",
      },
    ],
    workstreams: [],
    totalUnsettled: 1,
    returnedCount: 1,
    truncated: false,
  };
  expect(decodeResult(older)).toEqual(older);
});
