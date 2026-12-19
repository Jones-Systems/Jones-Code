import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { RoutingIndexInput } from "./routingIndex.ts";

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
