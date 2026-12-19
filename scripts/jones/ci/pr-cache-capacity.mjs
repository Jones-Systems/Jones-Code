import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

const repo = "Jones-Systems/Jones-Code";
const cacheEndpoint = `repos/${repo}/actions/caches`;
const targetBytes = 9 * 1024 ** 3;
export const OPEN_PR_GRACE_MS = 2 * 60 * 60 * 1000;
const prMergeRef = /^refs\/pull\/([1-9]\d*)\/merge$/;
const versionDigest = /^[a-f0-9]{64}$/;
const storeKey = /^vite-plus-Linux-(?:x64|arm64)-pnpm-[a-f0-9]{64}$/;
const resultKey = /^(jones-server-results-v1-pr-([1-9]\d*)-[a-f0-9]{64}-)[1-9]\d*-[1-9]\d*$/;
const mainPnpmStoreKey =
  /^(vite-plus-(?:Linux|macOS|Windows)-(?:x64|arm64|ia32)-pnpm)-[a-f0-9]{64}$/;
const mainSquashfsKey = /^(jones-nm-sqsh-v1-[a-z0-9]+-[a-z0-9]+)-.+$/;
const mainElectronKey = /^(electron-(?:Linux|macOS|Windows)-(?:X64|ARM64|x64|arm64))-[a-f0-9]{64}$/;
const mainPlaywrightKey =
  /^(playwright-chromium-shell-(?:Linux|macOS|Windows)-(?:X64|ARM64|x64|arm64))-[0-9A-Za-z._-]+$/;
const mainNativeElectronKey =
  /^(jones-native-electron-[a-z0-9._-]+-(?:x64|arm64))-[0-9A-Za-z._-]+-[a-f0-9]{64}$/;
const mainLockfileVerifiedKey =
  /^(pnpm-lockfile-verified-v1-(?:Linux|macOS|Windows)-(?:X64|ARM64|x64|arm64))-[a-f0-9]{64}$/;
const mainCacheFamilies = [
  // Keep newest pnpm store per OS and architecture (retain both x64 and arm64 stores on main).
  { pattern: mainPnpmStoreKey, keep: 1 },
  // Keep newest two SquashFS node_modules images per OS and architecture (matches KEEP_IMAGES = 2).
  { pattern: mainSquashfsKey, keep: 2 },
  { pattern: mainElectronKey, keep: 1 },
  { pattern: mainPlaywrightKey, keep: 1 },
  { pattern: mainNativeElectronKey, keep: 1 },
  { pattern: mainLockfileVerifiedKey, keep: 1 },
];

// GitHub returns sub-millisecond timestamps. Validate UTC calendar dates and
// compare fixed-width fractions without rounding distinct saves together.
function parseUtcTimestamp(value) {
  if (typeof value !== "string") return;
  const time = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/.exec(value);
  if (!time) return;
  const secondsMs = Date.parse(`${time[1]}Z`);
  if (!Number.isFinite(secondsMs) || new Date(secondsMs).toISOString() !== `${time[1]}.000Z`) {
    return;
  }
  const fraction = (time[2] ?? "").padEnd(9, "0");
  const subMs = Number(fraction.slice(3)) > 0 ? 1 : 0;
  return {
    key: `${time[1]}.${fraction}`,
    ms: secondsMs + Number(fraction.slice(0, 3)) + subMs,
  };
}

function resolveNowMs(now) {
  if (now === undefined) return Date.now();
  if (now instanceof Date) {
    const ms = now.getTime();
    if (Number.isFinite(ms)) return ms;
  } else if (typeof now === "number" && Number.isFinite(now)) {
    return now;
  } else if (typeof now === "string") {
    const parsed = parseUtcTimestamp(now);
    if (parsed) return parsed.ms;
  }
  throw new Error("Invalid current timestamp.");
}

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

  const created = parseUtcTimestamp(created_at);
  if (!created) return;
  return { group: `${match[1]}:${version}`, created: created.key };
}

function mainCacheFamily(key) {
  if (typeof key !== "string") return;
  for (const { pattern, keep } of mainCacheFamilies) {
    const match = pattern.exec(key);
    if (match) return { family: match[1], keep };
  }
}

function compareCreatedDesc(a, b) {
  if (a.created !== b.created) return a.created < b.created ? 1 : -1;
  return b.cache.id - a.cache.id;
}

function supersededMainCaches(caches) {
  const groups = new Map();
  for (const cache of caches) {
    if (cache.ref !== "refs/heads/main" || cache.size_in_bytes === 0) continue;
    const familyInfo = mainCacheFamily(cache.key);
    if (!familyInfo) continue;
    const created = parseUtcTimestamp(cache.created_at);
    if (!created) continue;
    let group = groups.get(familyInfo.family);
    if (!group) {
      group = { keep: familyInfo.keep, entries: [] };
      groups.set(familyInfo.family, group);
    }
    group.entries.push({ cache, created: created.key });
  }

  const superseded = [];
  for (const { keep, entries } of groups.values()) {
    if (entries.length <= keep) continue;
    entries.sort(compareCreatedDesc);
    const boundaryCreated = entries[keep - 1].created;
    for (const entry of entries.slice(keep)) {
      if (entry.created < boundaryCreated) {
        const lastAccess = Date.parse(entry.cache.last_accessed_at);
        if (!Number.isFinite(lastAccess)) {
          throw new Error(`Missing last-access timestamp for cache ${entry.cache.id}.`);
        }
        superseded.push({ ...entry.cache, lastAccess });
      }
    }
  }

  superseded.sort((a, b) => a.lastAccess - b.lastAccess || a.id - b.id);
  return superseded;
}

function isPastOpenPrGrace(cache, nowMs, graceMs) {
  const created = parseUtcTimestamp(cache.created_at);
  if (!created) return false;
  return nowMs - created.ms >= graceMs;
}

function evictionOrder(retainedCaches, allOpen, eligibleOpen, excess) {
  const mainStores = new Set();
  for (const cache of retainedCaches) {
    if (cache.ref !== "refs/heads/main" || cache.size_in_bytes === 0) continue;
    const store = storeIdentity(cache);
    if (store) mainStores.add(store);
  }
  const latest = new Map();
  for (const { key, result } of allOpen) {
    if (result && result.created > (latest.get(result.group)?.created ?? "")) {
      latest.set(result.group, { key, created: result.created });
    }
  }

  const copies = [];
  const superseded = [];
  const ordinary = [];
  for (const cache of eligibleOpen) {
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

function planEviction(pages, limit, api, { nowMs, openPrGraceMs }) {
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

    const openPrNumbers = candidates.length > 0 ? readOpenPrNumbers(api) : new Set();
    const closed = [];
    const open = [];
    for (const cache of candidates) {
      if (openPrNumbers.has(cache.prNumber)) {
        open.push({ ...cache, result: serverResult(cache) });
      } else {
        closed.push(cache);
      }
    }

    const supersededMain = supersededMainCaches(caches);
    const supersededMainIds = new Set(supersededMain.map(({ id }) => id));
    const retainedCaches = caches.filter(({ id }) => !supersededMainIds.has(id));

    let openExcess = usedBytes - limit;
    for (const cache of closed) openExcess -= cache.size_in_bytes;
    for (const cache of supersededMain) openExcess -= cache.size_in_bytes;

    const eligibleOpen = [];
    if (openExcess > 0) {
      for (const cache of open) {
        if (isPastOpenPrGrace(cache, nowMs, openPrGraceMs)) eligibleOpen.push(cache);
      }
    }

    // Explicit eviction priority: closed PRs -> superseded main -> open PRs >= 2h old.
    const ordered = [...closed, ...supersededMain];
    if (openExcess > 0 && eligibleOpen.length > 0) {
      ordered.push(...evictionOrder(retainedCaches, open, eligibleOpen, openExcess));
    }

    for (const { id, ref, size_in_bytes } of ordered) {
      evict.push({ id, ref, bytes: size_in_bytes });
      remainingBytes -= size_in_bytes;
      if (remainingBytes <= limit) break;
    }
  }
  return { usedBytes, remainingBytes, evict };
}

export function managePrCaches(
  api,
  { apply = false, limit = targetBytes, now, openPrGraceMs = OPEN_PR_GRACE_MS } = {},
) {
  const nowMs = resolveNowMs(now);
  if (typeof openPrGraceMs !== "number" || !Number.isFinite(openPrGraceMs) || openPrGraceMs < 0) {
    throw new Error("Invalid open-PR grace duration.");
  }
  const pages = JSON.parse(
    api([
      "--paginate",
      "--slurp",
      "-H",
      "Cache-Control: no-cache",
      `${cacheEndpoint}?per_page=100`,
    ]),
  );
  const plan = planEviction(pages, limit, api, { nowMs, openPrGraceMs });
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
        "Retained caches alone exceed the target. They remain eligible for GitHub eviction.",
      );
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
