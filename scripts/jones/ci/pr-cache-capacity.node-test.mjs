import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { OPEN_PR_GRACE_MS, managePrCaches } from "./pr-cache-capacity.mjs";

const root = NodePath.resolve(import.meta.dirname, "../../..");
const repo = "repos/Jones-Systems/Jones-Code/actions/caches";
const openPrEndpoint = "repos/Jones-Systems/Jones-Code/pulls?state=open&per_page=100";
const openPrRequest = ["--paginate", "--slurp", openPrEndpoint];
const fixtureNow = "2026-11-18T14:00:00Z";
const a = {
  id: 1,
  ref: "refs/pull/1/merge",
  size_in_bytes: 20,
  created_at: "2026-11-18T08:00:00Z",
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
const digest2 = "c".repeat(64);
const digest3 = "d".repeat(64);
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
  NodeAssert.deepEqual(managePrCaches(api, { apply: true, limit: 110, now: fixtureNow }).evict, []);
  NodeAssert.equal(calls.length, 1);
  NodeAssert.ok(calls[0].includes(`${repo}?per_page=100`));
});

NodeTest.test("counts all cache scopes and evicts the least recently used PR cache first", () => {
  const { api, calls } = fixture([other, a], [main, b]);
  NodeAssert.deepEqual(managePrCaches(api, { apply: true, limit: 115, now: fixtureNow }), {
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
  const ids = (limit) => managePrCaches(api, { limit, now: fixtureNow }).evict.map(({ id }) => id);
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
  const ids = (limit) => managePrCaches(api, { limit, now: fixtureNow }).evict.map(({ id }) => id);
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
    NodeAssert.equal(
      managePrCaches(api, { limit: 99, now: fixtureNow }).evict[0].id,
      b.id,
      JSON.stringify(change),
    );
  }
  for (const change of [
    { version: null },
    { version: " " },
    { key: store.key.replace("Linux", "macOS") },
    { key: "vite-plus-Linux-x64-pnpm-" },
  ]) {
    const { api } = fixture([{ ...store, ...change }, { ...shared, ...change }, b]);
    NodeAssert.equal(
      managePrCaches(api, { limit: 189, now: fixtureNow }).evict[0].id,
      b.id,
      JSON.stringify(change),
    );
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
    NodeAssert.equal(
      managePrCaches(api, { limit: 24, now: fixtureNow }).evict[0].id,
      b.id,
      JSON.stringify(change),
    );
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
    managePrCaches(api, { limit: 25, now: fixtureNow }).evict.map(({ id }) => id),
    [cold.id, result.id, newer.id],
  );
});

NodeTest.test(
  "reports a plan by default and never evicts a branch cache even if it cannot reach the target",
  () => {
    const { api, calls } = fixture([a, b, main, other]);
    const report = managePrCaches(api, { limit: 80, now: fixtureNow });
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
        { apply: true, limit: 20, now: fixtureNow },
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
    const report = managePrCaches(api, { apply: true, limit: 90, now: fixtureNow });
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
    managePrCaches(api, { limit: 185, now: fixtureNow }).evict.map(({ id }) => id),
    [closed.id],
  );
  NodeAssert.deepEqual(
    managePrCaches(api, { limit: 175, now: fixtureNow }).evict.map(({ id }) => id),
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
    NodeAssert.equal(managePrCaches(api, { limit: 40, now: fixtureNow }).evict[0].id, expected);
    NodeAssert.deepEqual(calls.slice(1), [openPrRequest]);
  }
});

NodeTest.test("skips all deletions after a failed or rate-limited open PR lookup", () => {
  for (const reason of ["network timeout", "API rate limit exceeded (HTTP 403)"]) {
    const { api, calls } = fixtureWithOpenPrs(() => {
      throw new Error(reason);
    }, [main, a]);
    NodeAssert.throws(() => managePrCaches(api, { apply: true, limit: 100, now: fixtureNow }), {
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
      () => managePrCaches(api, { apply: true, limit: 100, now: fixtureNow }),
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
  const report = managePrCaches(api, { apply: true, now: fixtureNow });
  NodeAssert.equal(report.limit, 9 * 1024 ** 3);
  NodeAssert.deepEqual(report.evict, []);
  NodeAssert.equal(calls.length, 1);
});

NodeTest.test(
  "enforces priority: closed PRs -> superseded main -> open PRs at least 2 hours old",
  () => {
    const now = "2026-11-18T14:00:00Z";
    const closedFresh = {
      id: 10,
      ref: "refs/pull/3/merge",
      key: `vite-plus-Linux-x64-pnpm-${digest3}`,
      size_in_bytes: 30,
      created_at: "2026-11-18T13:58:00Z",
      last_accessed_at: "2026-11-18T13:59:00Z",
    };
    const mainOld = {
      id: 11,
      ref: "refs/heads/main",
      key: `vite-plus-Linux-x64-pnpm-${digest}`,
      version,
      size_in_bytes: 50,
      created_at: "2026-11-17T08:00:00Z",
      last_accessed_at: "2026-11-18T06:00:00Z",
    };
    const mainNew = {
      id: 12,
      ref: "refs/heads/main",
      key: `vite-plus-Linux-x64-pnpm-${digest2}`,
      version,
      size_in_bytes: 50,
      created_at: "2026-11-18T12:00:00Z",
      last_accessed_at: "2026-11-18T13:50:00Z",
    };
    const openOld = {
      id: 13,
      ref: "refs/pull/1/merge",
      key: `electron-Linux-X64-${digest}`,
      size_in_bytes: 40,
      created_at: "2026-11-18T11:59:59Z",
      last_accessed_at: "2026-11-18T12:30:00Z",
    };
    const openFresh = {
      id: 14,
      ref: "refs/pull/2/merge",
      key: `electron-Linux-X64-${digest2}`,
      size_in_bytes: 40,
      created_at: "2026-11-18T13:50:00Z",
      last_accessed_at: "2026-11-18T13:55:00Z",
    };

    // Total = 210 bytes.
    const { api } = fixture([openFresh, mainNew, openOld, mainOld, closedFresh]);
    const evictIds = (limit) => managePrCaches(api, { limit, now }).evict.map(({ id }) => id);
    // Closed PR cache (even 2 minutes old) is reclaimed first.
    NodeAssert.deepEqual(evictIds(180), [closedFresh.id]);
    // Next tier is superseded main cache.
    NodeAssert.deepEqual(evictIds(130), [closedFresh.id, mainOld.id]);
    // Only after closed PRs and superseded main are exhausted does an open PR >= 2h old go.
    NodeAssert.deepEqual(evictIds(90), [closedFresh.id, mainOld.id, openOld.id]);
    // Fresh open PR cache (< 2h) and active main cache are never evicted even below 90 bytes.
    const report = managePrCaches(api, { limit: 10, now });
    NodeAssert.deepEqual(
      report.evict.map(({ id }) => id),
      [closedFresh.id, mainOld.id, openOld.id],
    );
    NodeAssert.equal(report.remainingBytes, mainNew.size_in_bytes + openFresh.size_in_bytes);
  },
);

NodeTest.test(
  "protects open PR caches younger than 2 hours and evicts at exact 2h boundary",
  () => {
    NodeAssert.equal(OPEN_PR_GRACE_MS, 2 * 60 * 60 * 1000);
    const now = "2026-11-18T14:00:00.000Z";
    const exactTwoHours = {
      ...a,
      id: 20,
      created_at: "2026-11-18T12:00:00.000Z",
      last_accessed_at: "2026-11-18T12:00:00Z",
    };
    const oneMsShort = {
      ...a,
      id: 21,
      created_at: "2026-11-18T12:00:00.001Z",
      last_accessed_at: "2026-11-18T12:00:01Z",
    };
    const oneMicrosecondShort = {
      ...a,
      id: 22,
      created_at: "2026-11-18T12:00:00.000001Z",
      last_accessed_at: "2026-11-18T12:00:01Z",
    };
    const fiveMinutesOldStoreCopy = {
      ...store,
      id: 23,
      created_at: "2026-11-18T13:55:00Z",
      last_accessed_at: "2026-11-18T13:55:00Z",
    };
    const missingCreatedAt = {
      id: 24,
      ref: "refs/pull/1/merge",
      size_in_bytes: 20,
      last_accessed_at: "2026-11-18T01:00:00Z",
    };
    const futureCreatedAt = {
      ...a,
      id: 25,
      created_at: "2026-11-18T14:05:00Z",
      last_accessed_at: "2026-11-18T14:05:00Z",
    };
    const { api } = fixture([
      shared,
      oneMsShort,
      oneMicrosecondShort,
      fiveMinutesOldStoreCopy,
      missingCreatedAt,
      futureCreatedAt,
      exactTwoHours,
    ]);
    const report = managePrCaches(api, { limit: 1, now });
    NodeAssert.deepEqual(
      report.evict.map(({ id }) => id),
      [exactTwoHours.id],
    );
  },
);

NodeTest.test(
  "ranks an older open PR server result as superseded by a fresh save without evicting the fresh save",
  () => {
    const now = "2026-11-18T14:00:00Z";
    const oldResult = {
      ...result,
      id: 30,
      created_at: "2026-11-18T10:00:00Z",
      last_accessed_at: "2026-11-18T11:00:00Z",
    };
    const freshResult = {
      ...newer,
      id: 31,
      created_at: "2026-11-18T13:50:00Z",
      last_accessed_at: "2026-11-18T13:50:00Z",
    };
    const oldOrdinary = {
      ...b,
      id: 32,
      created_at: "2026-11-18T09:00:00Z",
      last_accessed_at: "2026-11-18T09:00:00Z",
    };
    const { api } = fixture([oldOrdinary, oldResult, freshResult]);
    NodeAssert.deepEqual(
      managePrCaches(api, { limit: 25, now }).evict.map(({ id }) => id),
      [oldResult.id],
    );
    NodeAssert.deepEqual(
      managePrCaches(api, { limit: 1, now }).evict.map(({ id }) => id),
      [oldResult.id, oldOrdinary.id],
    );
  },
);

NodeTest.test(
  "retains both distinct-architecture main pnpm stores and KEEP_IMAGES=2 SquashFS images",
  () => {
    const now = "2026-11-18T14:00:00Z";
    const x64Old = {
      id: 40,
      ref: "refs/heads/main",
      key: `vite-plus-Linux-x64-pnpm-${digest}`,
      size_in_bytes: 100,
      created_at: "2026-11-16T00:00:00Z",
      last_accessed_at: "2026-11-17T00:00:00Z",
    };
    const x64New = {
      id: 41,
      ref: "refs/heads/main",
      key: `vite-plus-Linux-x64-pnpm-${digest2}`,
      size_in_bytes: 100,
      created_at: "2026-11-18T00:00:00Z",
      last_accessed_at: "2026-11-18T12:00:00Z",
    };
    const arm64Only = {
      id: 42,
      ref: "refs/heads/main",
      key: `vite-plus-Linux-arm64-pnpm-${digest}`,
      size_in_bytes: 80,
      created_at: "2026-11-15T00:00:00Z",
      last_accessed_at: "2026-11-15T00:00:00Z",
    };
    const macArm64Only = {
      id: 43,
      ref: "refs/heads/main",
      key: `vite-plus-macOS-arm64-pnpm-${digest}`,
      size_in_bytes: 70,
      created_at: "2026-11-14T00:00:00Z",
      last_accessed_at: "2026-11-14T00:00:00Z",
    };
    const sqsh1 = {
      id: 44,
      ref: "refs/heads/main",
      key: "jones-nm-sqsh-v1-linux-x64-ubuntu24-node26.15.1-pnpm12.14.0-el-unset-1111",
      size_in_bytes: 60,
      created_at: "2026-11-16T01:00:00Z",
      last_accessed_at: "2026-11-16T01:00:00Z",
    };
    const sqsh2 = {
      id: 45,
      ref: "refs/heads/main",
      key: "jones-nm-sqsh-v1-linux-x64-ubuntu24-node26.15.1-pnpm12.14.0-el-unset-2222",
      size_in_bytes: 60,
      created_at: "2026-11-17T01:00:00Z",
      last_accessed_at: "2026-11-17T01:00:00Z",
    };
    const sqsh3 = {
      id: 46,
      ref: "refs/heads/main",
      key: "jones-nm-sqsh-v1-linux-x64-ubuntu24-node26.15.1-pnpm12.14.0-el-unset-3333",
      size_in_bytes: 60,
      created_at: "2026-11-18T01:00:00Z",
      last_accessed_at: "2026-11-18T01:00:00Z",
    };

    // With only the newest x64, arm64, macOS-arm64 stores and 2 images, nothing is evicted.
    const activeOnly = fixtureWithOpenPrs(() => {
      NodeAssert.fail("Unexpected open PR request when no PR caches exist");
    }, [x64New, arm64Only, macArm64Only, sqsh2, sqsh3]);
    NodeAssert.deepEqual(managePrCaches(activeOnly.api, { limit: 1, now }).evict, []);
    NodeAssert.equal(activeOnly.calls.length, 1);

    // Adding an older x64 pnpm store and a 3rd SquashFS image evicts only those two in LRU order,
    // preserving x64New, arm64Only, macArm64Only, sqsh2, and sqsh3.
    const withSuperseded = fixtureWithOpenPrs(() => {
      NodeAssert.fail("Unexpected open PR request when no PR caches exist");
    }, [x64Old, x64New, arm64Only, macArm64Only, sqsh1, sqsh2, sqsh3]);
    const report = managePrCaches(withSuperseded.api, { limit: 1, now });
    NodeAssert.deepEqual(
      report.evict.map(({ id }) => id),
      [sqsh1.id, x64Old.id],
    );
    NodeAssert.equal(withSuperseded.calls.length, 1);
  },
);

NodeTest.test("evicts superseded main tool caches and ignores unknown keys, ties and stubs", () => {
  const now = "2026-11-18T14:00:00Z";
  const electronOld = {
    id: 50,
    ref: "refs/heads/main",
    key: `electron-Linux-X64-${digest}`,
    size_in_bytes: 30,
    created_at: "2026-11-16T00:00:00Z",
    last_accessed_at: "2026-11-16T00:00:00Z",
  };
  const electronNew = {
    ...electronOld,
    id: 51,
    key: `electron-Linux-X64-${digest2}`,
    created_at: "2026-11-18T00:00:00Z",
    last_accessed_at: "2026-11-18T00:00:00Z",
  };
  const playwrightOld = {
    id: 52,
    ref: "refs/heads/main",
    key: "playwright-chromium-shell-Linux-X64-1.63.0",
    size_in_bytes: 25,
    created_at: "2026-11-15T00:00:00Z",
    last_accessed_at: "2026-11-15T00:00:00Z",
  };
  const playwrightNew = {
    ...playwrightOld,
    id: 53,
    key: "playwright-chromium-shell-Linux-X64-1.64.1",
    created_at: "2026-11-18T00:00:00Z",
    last_accessed_at: "2026-11-18T00:00:00Z",
  };
  const nativeOld = {
    id: 54,
    ref: "refs/heads/main",
    key: `jones-native-electron-ubuntu-24.04-x64-44.9.0-${digest}`,
    size_in_bytes: 40,
    created_at: "2026-11-14T00:00:00Z",
    last_accessed_at: "2026-11-14T00:00:00Z",
  };
  const nativeNew = {
    ...nativeOld,
    id: 55,
    key: `jones-native-electron-ubuntu-24.04-x64-44.10.1-${digest2}`,
    created_at: "2026-11-18T00:00:00Z",
    last_accessed_at: "2026-11-18T00:00:00Z",
  };
  const lockfileOld = {
    id: 56,
    ref: "refs/heads/main",
    key: `pnpm-lockfile-verified-v1-Linux-X64-${digest}`,
    size_in_bytes: 10,
    created_at: "2026-11-17T00:00:00Z",
    last_accessed_at: "2026-11-17T00:00:00Z",
  };
  const lockfileNew = {
    ...lockfileOld,
    id: 57,
    key: `pnpm-lockfile-verified-v1-Linux-X64-${digest2}`,
    created_at: "2026-11-18T00:00:00Z",
    last_accessed_at: "2026-11-18T00:00:00Z",
  };
  const tiedA = {
    id: 58,
    ref: "refs/heads/main",
    key: `electron-macOS-ARM64-${digest}`,
    size_in_bytes: 15,
    created_at: "2026-11-18T00:00:00Z",
    last_accessed_at: "2026-11-18T00:00:00Z",
  };
  const tiedB = {
    ...tiedA,
    id: 59,
    key: `electron-macOS-ARM64-${digest2}`,
  };
  const zeroStub = {
    id: 60,
    ref: "refs/heads/main",
    key: `vite-plus-Linux-arm64-pnpm-${digest2}`,
    size_in_bytes: 0,
    created_at: "2026-11-18T13:00:00Z",
    last_accessed_at: "2026-11-18T13:00:00Z",
  };
  const realArm64 = {
    id: 61,
    ref: "refs/heads/main",
    key: `vite-plus-Linux-arm64-pnpm-${digest}`,
    size_in_bytes: 50,
    created_at: "2026-11-17T00:00:00Z",
    last_accessed_at: "2026-11-17T00:00:00Z",
  };
  const unknownMain = {
    id: 62,
    ref: "refs/heads/main",
    key: "jones-custom-main-cache-v1",
    size_in_bytes: 20,
    created_at: "2026-11-10T00:00:00Z",
    last_accessed_at: "2026-11-10T00:00:00Z",
  };
  const page = [
    electronOld,
    electronNew,
    playwrightOld,
    playwrightNew,
    nativeOld,
    nativeNew,
    lockfileOld,
    lockfileNew,
    tiedA,
    tiedB,
    zeroStub,
    realArm64,
    unknownMain,
    other,
  ];
  const { api } = fixtureWithOpenPrs(() => {
    NodeAssert.fail("Unexpected open PR request");
  }, page);
  const report = managePrCaches(api, { limit: 1, now });
  NodeAssert.deepEqual(
    report.evict.map(({ id }) => id),
    [nativeOld.id, playwrightOld.id, electronOld.id, lockfileOld.id],
  );
});

NodeTest.test(
  "does not treat an open PR pnpm store as backed by a superseded main store being evicted",
  () => {
    const now = "2026-11-18T14:00:00Z";
    const mainOld = {
      ...shared,
      id: 70,
      created_at: "2026-11-16T00:00:00Z",
      last_accessed_at: "2026-11-16T00:00:00Z",
    };
    const mainNew = {
      ...shared,
      id: 71,
      key: `vite-plus-Linux-x64-pnpm-${digest2}`,
      created_at: "2026-11-18T00:00:00Z",
      last_accessed_at: "2026-11-18T10:00:00Z",
    };
    const prCopyOfOld = {
      ...store,
      id: 72,
      created_at: "2026-11-18T08:00:00Z",
      last_accessed_at: "2026-11-18T11:00:00Z",
    };
    const prOlderOrdinary = {
      ...b,
      id: 73,
      created_at: "2026-11-18T08:00:00Z",
      last_accessed_at: "2026-11-18T09:00:00Z",
    };
    // Total = 90 + 90 + 80 + 20 = 280. Limit = 180 -> mainOld (90) leaves shortfall 10.
    // Because mainOld is being evicted, prCopyOfOld is no longer backed by retained main,
    // so LRU prOlderOrdinary (20) goes before prCopyOfOld (80).
    const { api } = fixture([mainOld, mainNew, prCopyOfOld, prOlderOrdinary]);
    NodeAssert.deepEqual(
      managePrCaches(api, { limit: 180, now }).evict.map(({ id }) => id),
      [mainOld.id, prOlderOrdinary.id],
    );
  },
);

NodeTest.test(
  "capacity workflow triggers on hourly schedule, PR close and dispatch and loads trusted main policy",
  () => {
    const workflow = NodeFS.readFileSync(
      NodePath.join(root, ".github/workflows/jones-pr-cache-capacity.yml"),
      "utf8",
    );
    NodeAssert.doesNotMatch(workflow, /\bworkflow_run:/);
    NodeAssert.match(workflow, /schedule:\n\s+- cron: "23 \* \* \* \*"/);
    NodeAssert.match(workflow, /pull_request:\n\s+types: \[closed\]/);
    NodeAssert.match(workflow, /workflow_dispatch:/);
    NodeAssert.match(
      workflow,
      /github\.event_name == 'pull_request' && 'refs\/heads\/main' \|\| github\.sha/,
    );
    NodeAssert.match(
      workflow,
      /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/,
    );
  },
);

NodeTest.test("direct setup-vp callers in ci.yml never write PR-scoped pnpm stores", () => {
  const ci = NodeFS.readFileSync(NodePath.join(root, ".github/workflows/ci.yml"), "utf8");
  const setupVpPattern =
    /- name:[^\n]+\n\s+uses: voidzero-dev\/setup-vp@[\s\S]*?(?=\n\s+- |\n  [a-z_]+:)/g;
  const setupVpSteps = [...ci.matchAll(setupVpPattern)];
  NodeAssert.equal(setupVpSteps.length, 4);
  for (const [step] of setupVpSteps) {
    NodeAssert.doesNotMatch(step, /\bcache:\s*true\b/, step);
    const cacheLine = step.match(/\bcache:\s*(.+)/)?.[1]?.trim();
    NodeAssert.ok(cacheLine, step);
    if (cacheLine !== "false") {
      NodeAssert.match(cacheLine, /github\.event_name != 'pull_request'/, step);
      NodeAssert.match(cacheLine, /github\.ref == 'refs\/heads\/main'/, step);
    }
  }
});
