import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import { managePrCaches } from "./pr-cache-capacity.mjs";

const repo = "repos/Jones-Systems/Jones-Code/actions/caches";
const openPrEndpoint = "repos/Jones-Systems/Jones-Code/pulls?state=open&per_page=100";
const openPrRequest = ["--paginate", "--slurp", openPrEndpoint];
const a = {
  id: 1,
  ref: "refs/pull/1/merge",
  size_in_bytes: 20,
  last_accessed_at: "2026-11-18T10:00:00Z",
};
const b = {
  ...a,
  id: 2,
  ref: "refs/pull/2/merge",
  last_accessed_at: "2026-11-18T09:00:00Z",
};
const main = {
  ...b,
  id: 3,
  ref: "refs/heads/main",
  size_in_bytes: 90,
  last_accessed_at: "2026-11-18T05:00:00Z",
};
const other = { ...main, id: 4, ref: "refs/heads/topic", size_in_bytes: 5 };
const version = "a".repeat(64);
const digest = "b".repeat(64);
const store = { ...a, key: `vite-plus-Linux-x64-pnpm-${digest}`, version, size_in_bytes: 80 };
const shared = { ...main, key: store.key, version };
const result = {
  ...a,
  id: 5,
  key: `jones-server-results-v1-pr-1-${digest}-123-1`,
  version,
  created_at: "2026-11-18T08:00:00.123456Z",
  size_in_bytes: 5,
};
const newer = {
  ...result,
  id: 6,
  key: `jones-server-results-v1-pr-1-${digest}-123-2`,
  created_at: "2026-11-18T08:00:00.123457Z",
};

function fixture(...pages) {
  return fixtureWithOpenPrs(() => JSON.stringify([[{ number: 1 }, { number: 2 }]]), ...pages);
}

function fixtureWithOpenPrs(openPrResponse, ...pages) {
  const total_count = pages.flat().length;
  const calls = [];
  return {
    calls,
    api(args) {
      calls.push(args);
      if (args.includes(`${repo}?per_page=100`)) {
        return JSON.stringify(pages.map((actions_caches) => ({ total_count, actions_caches })));
      }
      if (args.includes(openPrEndpoint)) return openPrResponse();
    },
  };
}

NodeTest.test("keeps all caches when within the budget", () => {
  const { api, calls } = fixture([main], [a]);
  NodeAssert.deepEqual(managePrCaches(api, { apply: true, limit: 110 }).evict, []);
  NodeAssert.equal(calls.length, 1);
  NodeAssert.ok(calls[0].includes(`${repo}?per_page=100`));
});

NodeTest.test("counts all cache scopes and evicts the least recently used PR cache first", () => {
  const { api, calls } = fixture([other, a], [main, b]);
  NodeAssert.deepEqual(managePrCaches(api, { apply: true, limit: 115 }), {
    applied: true,
    limit: 115,
    usedBytes: 135,
    remainingBytes: 115,
    evict: [{ id: 2, ref: b.ref, bytes: 20 }],
  });
  NodeAssert.deepEqual(calls.slice(1), [openPrRequest, ["--method", "DELETE", `${repo}/2`]]);
});

NodeTest.test("uses superseded results when they can spare a large PR store backed by main", () => {
  // 200 bytes across two pages, including 5 superseded bytes and an 80-byte copy.
  const { api, calls } = fixture([b, result, store], [newer, shared]);
  const ids = (limit) => managePrCaches(api, { limit }).evict.map(({ id }) => id);
  NodeAssert.deepEqual(ids(200), []);
  NodeAssert.deepEqual(ids(195), [result.id]);
  NodeAssert.deepEqual(ids(194), [store.id]);
  NodeAssert.deepEqual(ids(115), [store.id, result.id]);
  NodeAssert.deepEqual(ids(114), [store.id, result.id, b.id]);
  NodeAssert.equal(calls.length, 9);
});

NodeTest.test("rechecks the shortfall before taking a second store", () => {
  const key = store.key.replace("x64", "arm64");
  const arm = { ...store, key, id: 7 };
  const { api } = fixture([arm, shared, result, newer], [store, { ...shared, key, id: 8 }]);
  const ids = (limit) => managePrCaches(api, { limit }).evict.map(({ id }) => id);
  NodeAssert.deepEqual(ids(265), [store.id, result.id]);
  NodeAssert.deepEqual(ids(264), [store.id, arm.id]);
});

NodeTest.test("requires a nonempty Linux pnpm store with the exact key and version on main", () => {
  for (const change of [
    { ref: other.ref },
    { size_in_bytes: 0 },
    { key: store.key.replace("x64", "arm64") },
    { version: digest },
  ]) {
    const { api } = fixture([store, { ...shared, ...change }, b]);
    NodeAssert.equal(managePrCaches(api, { limit: 99 }).evict[0].id, b.id, JSON.stringify(change));
  }
  for (const change of [
    { version: null },
    { version: " " },
    { key: store.key.replace("Linux", "macOS") },
    { key: "vite-plus-Linux-x64-pnpm-" },
  ]) {
    const { api } = fixture([{ ...store, ...change }, { ...shared, ...change }, b]);
    NodeAssert.equal(managePrCaches(api, { limit: 189 }).evict[0].id, b.id, JSON.stringify(change));
  }
});

NodeTest.test("only a strictly newer save in the same PR result group proves supersession", () => {
  for (const change of [
    { ref: b.ref },
    { key: newer.key.replace(digest, version) },
    { key: newer.key.replace("-pr-1-", "-pr-2-") },
    { key: newer.key + "-extra" },
    { key: result.key },
    { version: digest },
    { size_in_bytes: 0 },
    { created_at: "2026-11-18T08:00:00.1234560Z" },
    { created_at: "2027-02-30T08:00:00Z" },
    { created_at: null },
  ]) {
    const { api } = fixture([result, { ...newer, ...change }, b]);
    NodeAssert.equal(managePrCaches(api, { limit: 24 }).evict[0].id, b.id, JSON.stringify(change));
  }
});

NodeTest.test("orders superseded results by last access and then ID", () => {
  const latest = {
    ...result,
    id: 7,
    key: result.key.replace("123", "122"),
    created_at: b.last_accessed_at,
  };
  const cold = {
    ...result,
    id: 8,
    key: result.key.replace("123", "121"),
    last_accessed_at: b.last_accessed_at,
  };
  const { api } = fixture([latest, newer, result, b, cold]);
  NodeAssert.deepEqual(
    managePrCaches(api, { limit: 25 }).evict.map(({ id }) => id),
    [cold.id, result.id, newer.id],
  );
});

NodeTest.test(
  "reports a plan by default and never evicts a branch cache even if it cannot reach the target",
  () => {
    const { api, calls } = fixture([a, b, main, other]);
    const report = managePrCaches(api, { limit: 80 });
    NodeAssert.equal(report.applied, false);
    NodeAssert.equal(report.remainingBytes, 95);
    NodeAssert.deepEqual(
      report.evict.map(({ id }) => id),
      [2, 1],
    );
    NodeAssert.deepEqual(calls.slice(1), [openPrRequest]);
  },
);

NodeTest.test("refuses to act on duplicate, incomplete or malformed list results", () => {
  for (const pages of [
    [{ total_count: 3, actions_caches: [a, a, main] }],
    [{ total_count: 3, actions_caches: [a, main] }],
    [{ total_count: 2, actions_caches: [a, { ...main, size_in_bytes: "90" }] }],
    [{ total_count: 2, actions_caches: [a, { ...b, last_accessed_at: null }] }],
  ]) {
    NodeAssert.throws(() =>
      managePrCaches(
        (args) => {
          NodeAssert.equal(args[0], "--paginate");
          return JSON.stringify(pages);
        },
        { apply: true, limit: 20 },
      ),
    );
  }
});

NodeTest.test(
  "evicts closed or merged PR archives before superseded and unique open PR archives",
  () => {
    const closedOld = { ...a, id: 7, ref: "refs/pull/3/merge" };
    const closedNew = {
      ...closedOld,
      id: 8,
      last_accessed_at: "2026-11-18T11:00:00Z",
    };
    const { api, calls } = fixture([closedNew, b, shared], [newer, closedOld, result]);
    const expected = [closedOld.id, closedNew.id, result.id, b.id, newer.id];
    const report = managePrCaches(api, { apply: true, limit: 90 });
    NodeAssert.deepEqual(
      report.evict.map(({ id }) => id),
      expected,
    );
    NodeAssert.deepEqual(calls.slice(1), [
      openPrRequest,
      ...expected.map((id) => ["--method", "DELETE", `${repo}/${id}`]),
    ]);
  },
);

NodeTest.test("uses only the remaining shortfall to rank open PR archives", () => {
  const closed = { ...b, ref: "refs/pull/3/merge" };
  const { api } = fixture([shared, store, result, newer, closed]);
  NodeAssert.deepEqual(
    managePrCaches(api, { limit: 185 }).evict.map(({ id }) => id),
    [closed.id],
  );
  NodeAssert.deepEqual(
    managePrCaches(api, { limit: 175 }).evict.map(({ id }) => id),
    [closed.id, result.id],
  );
});

NodeTest.test("recognizes open PRs from every slurped page and accepts an empty page", () => {
  const closed = { ...a, id: 7, ref: "refs/pull/3/merge" };
  for (const [pages, expected] of [
    [[[{ number: 1 }], [{ number: 2 }]], closed.id],
    [[[]], b.id],
  ]) {
    const { api, calls } = fixtureWithOpenPrs(() => JSON.stringify(pages), [a, b, closed]);
    NodeAssert.equal(managePrCaches(api, { limit: 40 }).evict[0].id, expected);
    NodeAssert.deepEqual(calls.slice(1), [openPrRequest]);
  }
});

NodeTest.test("skips all deletions after a failed or rate-limited open PR lookup", () => {
  for (const reason of ["network timeout", "API rate limit exceeded (HTTP 403)"]) {
    const { api, calls } = fixtureWithOpenPrs(() => {
      throw new Error(reason);
    }, [main, a]);
    NodeAssert.throws(() => managePrCaches(api, { apply: true, limit: 100 }), {
      message: `No caches deleted. Open PR lookup failed: ${reason}`,
    });
    NodeAssert.deepEqual(calls.slice(1), [openPrRequest]);
  }
});

NodeTest.test("skips all deletions after a malformed open PR response", () => {
  for (const response of [
    "<html>",
    "null",
    "[]",
    '[{"number":1}]',
    '[[],{"number":2}]',
    '[[{"number":1}],[{"number":"2"}]]',
    "[[null]]",
    "[[{}]]",
    '[[{"number":0}]]',
    '[[{"number":-1}]]',
    '[[{"number":1.5}]]',
    '[[{"number":9007199254740992}]]',
    '[[{"number":1}],[{"number":1}]]',
  ]) {
    const { api, calls } = fixtureWithOpenPrs(() => response, [main, a]);
    NodeAssert.throws(
      () => managePrCaches(api, { apply: true, limit: 100 }),
      /^Error: No caches deleted\. Open PR lookup failed:/,
      response,
    );
    NodeAssert.deepEqual(calls.slice(1), [openPrRequest]);
  }
});

NodeTest.test("skips the open PR lookup below the default 9 GiB target", () => {
  const { api, calls } = fixtureWithOpenPrs(() => {
    NodeAssert.fail("Unexpected open PR request");
  }, [main, a]);
  const report = managePrCaches(api, { apply: true });
  NodeAssert.equal(report.limit, 9 * 1024 ** 3);
  NodeAssert.deepEqual(report.evict, []);
  NodeAssert.equal(calls.length, 1);
});
