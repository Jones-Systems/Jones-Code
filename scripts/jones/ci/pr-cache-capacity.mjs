import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

const repo = "Jones-Systems/Jones-Code";
const cacheEndpoint = `repos/${repo}/actions/caches`;
const targetBytes = 9 * 1024 ** 3;
const prMergeRef = /^refs\/pull\/([1-9]\d*)\/merge$/;
const versionDigest = /^[a-f0-9]{64}$/;
const storeKey = /^vite-plus-Linux-(?:x64|arm64)-pnpm-[a-f0-9]{64}$/;
const resultKey = /^(jones-server-results-v1-pr-([1-9]\d*)-[a-f0-9]{64}-)[1-9]\d*-[1-9]\d*$/;

function storeIdentity({ key, version }) {
  if (typeof key !== "string" || !storeKey.test(key)) return;
  if (typeof version !== "string" || !versionDigest.test(version)) return;
  return `${key}:${version}`;
}

function serverResult({ key, ref, version, created_at }) {
  if (typeof key !== "string" || typeof created_at !== "string") return;
  if (typeof version !== "string" || !versionDigest.test(version)) return;
  const match = resultKey.exec(key);
  if (!match || ref !== `refs/pull/${match[2]}/merge`) return;

  // GitHub returns sub-millisecond timestamps. Validate UTC calendar dates
  // and compare fixed-width fractions without rounding distinct saves together.
  const time = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/.exec(created_at);
  if (!time || new Date(`${time[1]}Z`).toJSON() !== `${time[1]}.000Z`) return;
  return { group: `${match[1]}:${version}`, created: time[1] + (time[2] ?? "").padEnd(9, "0") };
}

function evictionOrder(caches, candidates, excess) {
  const mainStores = new Set();
  for (const cache of caches) {
    if (cache.ref !== "refs/heads/main" || cache.size_in_bytes === 0) continue;
    const store = storeIdentity(cache);
    if (store) mainStores.add(store);
  }
  const latest = new Map();
  for (const { key, result } of candidates) {
    if (result && result.created > (latest.get(result.group)?.created ?? "")) {
      latest.set(result.group, { key, created: result.created });
    }
  }

  const copies = [];
  const superseded = [];
  const ordinary = [];
  for (const cache of candidates) {
    const { result } = cache;
    const newer = result && latest.get(result.group);
    if (mainStores.has(storeIdentity(cache))) {
      copies.push(cache);
    } else if (newer && newer.key !== cache.key && result.created < newer.created) {
      superseded.push(cache);
    } else {
      ordinary.push(cache);
    }
  }

  // Only lead with large stores when the smaller results cannot cover the
  // shortfall. Each group retains the original least-recently-used order.
  let covered = superseded.reduce((sum, cache) => sum + cache.size_in_bytes, 0);
  let count = 0;
  while (covered < excess && count < copies.length) {
    covered += copies[count].size_in_bytes;
    count++;
  }
  return [...copies.slice(0, count), ...superseded, ...copies.slice(count), ...ordinary];
}

function readOpenPrNumbers(api) {
  try {
    const response = api(["--paginate", "--slurp", `repos/${repo}/pulls?state=open&per_page=100`]);
    let pages;
    try {
      pages = JSON.parse(response);
    } catch {
      throw new Error("Response was not valid JSON.");
    }
    if (!Array.isArray(pages) || pages.length === 0) {
      throw new Error("Expected a nonempty array of PR pages.");
    }

    const numbers = new Set();
    for (const [pageIndex, page] of pages.entries()) {
      if (!Array.isArray(page)) throw new Error(`PR page ${pageIndex + 1} was not an array.`);
      for (const [index, pr] of page.entries()) {
        if (!Number.isSafeInteger(pr?.number) || pr.number <= 0) {
          throw new Error(`Invalid PR number at page ${pageIndex + 1}, entry ${index + 1}.`);
        }
        const number = String(pr.number);
        if (numbers.has(number)) throw new Error(`Duplicate open PR number ${number}.`);
        numbers.add(number);
      }
    }
    return numbers;
  } catch (error) {
    // An incomplete listing cannot distinguish closed PRs from unseen open PRs.
    throw new Error(`No caches deleted. Open PR lookup failed: ${error.message}`, { cause: error });
  }
}

function planEviction(pages, limit, api) {
  const caches = pages.flatMap(({ actions_caches }) => actions_caches);
  const ids = new Set(caches.map(({ id }) => id));

  if (
    pages.length === 0 ||
    pages.some(({ total_count }) => total_count !== caches.length) ||
    ids.size !== caches.length ||
    caches.some(
      (cache) =>
        !Number.isSafeInteger(cache.id) ||
        cache.id <= 0 ||
        !Number.isSafeInteger(cache.size_in_bytes) ||
        cache.size_in_bytes < 0 ||
        typeof cache.ref !== "string",
    )
  ) {
    throw new Error("Cache inventory changed or was incomplete. Recheck before deleting.");
  }

  const usedBytes = caches.reduce((sum, cache) => sum + cache.size_in_bytes, 0);
  let remainingBytes = usedBytes;
  const evict = [];
  if (remainingBytes > limit) {
    const candidates = [];
    for (const cache of caches) {
      const ref = prMergeRef.exec(cache.ref);
      if (!ref || cache.size_in_bytes === 0) continue;
      const lastAccess = Date.parse(cache.last_accessed_at);
      if (!Number.isFinite(lastAccess)) {
        throw new Error(`Missing last-access timestamp for cache ${cache.id}.`);
      }
      candidates.push({ ...cache, lastAccess, prNumber: ref[1] });
    }
    candidates.sort((a, b) => a.lastAccess - b.lastAccess || a.id - b.id);

    const openPrNumbers = readOpenPrNumbers(api);
    const closed = [];
    const open = [];
    let openExcess = usedBytes - limit;
    for (const cache of candidates) {
      if (openPrNumbers.has(cache.prNumber)) {
        open.push({ ...cache, result: serverResult(cache) });
      } else {
        closed.push(cache);
        openExcess -= cache.size_in_bytes;
      }
    }

    const ordered =
      openExcess > 0 ? [...closed, ...evictionOrder(caches, open, openExcess)] : closed;
    for (const { id, ref, size_in_bytes } of ordered) {
      evict.push({ id, ref, bytes: size_in_bytes });
      remainingBytes -= size_in_bytes;
      if (remainingBytes <= limit) break;
    }
  }
  return { usedBytes, remainingBytes, evict };
}

export function managePrCaches(api, { apply = false, limit = targetBytes } = {}) {
  const pages = JSON.parse(
    api([
      "--paginate",
      "--slurp",
      "-H",
      "Cache-Control: no-cache",
      `${cacheEndpoint}?per_page=100`,
    ]),
  );
  const plan = planEviction(pages, limit, api);
  if (apply) {
    for (const { id } of plan.evict) {
      api(["--method", "DELETE", `${cacheEndpoint}/${id}`]);
    }
  }
  return { applied: apply, limit, ...plan };
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--apply")) {
    throw new Error("Usage: node scripts/jones/ci/pr-cache-capacity.mjs [--apply]");
  }
  try {
    const report = managePrCaches(
      (apiArgs) => {
        try {
          return NodeChildProcess.execFileSync("gh", ["api", ...apiArgs], {
            encoding: "utf8",
            maxBuffer: 32 * 1024 ** 2,
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 10_000,
          });
        } catch (error) {
          throw new Error(error.stderr?.trim() || error.message, { cause: error });
        }
      },
      { apply: args[0] === "--apply" },
    );
    console.log(JSON.stringify(report, null, 2));
    if (report.remainingBytes > report.limit) {
      console.log(
        "Shared caches alone exceed the target. They remain eligible for GitHub eviction.",
      );
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
