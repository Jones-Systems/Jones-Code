import type { JonesChange, JonesChangeResult } from "@t3tools/contracts/jones/jonesUpdates";
import type { JonesActionsTransport } from "@t3tools/shared/jones/jonesActions";
import * as Schema from "effect/Schema";

const root = "repos/Jones-Systems/Jones-Code";
const sha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));
const pull = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  updated_at: Schema.String,
  merged_at: Schema.NullOr(Schema.String),
  merge_commit_sha: Schema.NullOr(sha),
});
const decodePull = Schema.decodeUnknownSync(pull);
const decodePage = Schema.decodeUnknownSync(Schema.Array(pull));
const decodeCommit = Schema.decodeUnknownSync(Schema.Struct({ sha }));
const unavailable: JonesChangeResult = { status: "unavailable", changes: [] };

// Before merge GitHub can put a speculative test merge in merge_commit_sha.
// After merge this is the resulting commit, including for squash merges.
function merged(pr: typeof pull.Type): JonesChange | undefined {
  if (!pr.merged_at || !pr.merge_commit_sha) return undefined;
  return { number: pr.number, title: pr.title, sha: pr.merge_commit_sha };
}

async function recent(
  api: JonesActionsTransport["api"],
  signal: AbortSignal,
): Promise<JonesChangeResult> {
  const found = new Map<number, { at: string; change: JonesChange }>();
  for (let page = 1; page <= 4; page++) {
    const rows = decodePage(
      await api(
        `${root}/pulls?state=closed&sort=updated&direction=desc&per_page=30&page=${page}`,
        signal,
      ),
    );
    for (const row of rows) {
      if (row.merged_at === null) continue;
      const change = merged(row);
      if (!change) return unavailable;
      found.set(row.number, { at: row.merged_at, change });
    }
    const newest = [...found.values()].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 10);
    // A later comment moves an old PR up the page. No unseen PR can have
    // merged after its last update, so stop only once the top ten are proved.
    if (rows.length < 30 || (newest.length === 10 && rows.at(-1)!.updated_at <= newest[9]!.at)) {
      return { status: "ok", changes: newest.map((row) => row.change) };
    }
  }
  return unavailable;
}

async function lookup(api: JonesActionsTransport["api"], ref: string): Promise<JonesChangeResult> {
  const signal = AbortSignal.timeout(8_000);
  if (ref === "recent") return recent(api, signal);
  if (/^pr-[1-9][0-9]{0,9}$/.test(ref)) {
    const number = Number(ref.slice(3));
    const pr = decodePull(await api(`${root}/pulls/${number}`, signal));
    if (pr.number !== number) return unavailable;
    if (pr.merged_at === null) return { status: "unmerged", changes: [] };
    const change = merged(pr);
    return change ? { status: "ok", changes: [change] } : unavailable;
  }
  if (!/^[a-f0-9]{7,40}$/.test(ref)) return unavailable;
  const commit =
    ref.length === 40 ? ref : decodeCommit(await api(`${root}/commits/${ref}`, signal)).sha;
  if (!commit.startsWith(ref)) return unavailable;
  return { status: "ok", changes: [{ number: null, title: "", sha: commit }] };
}

export function makeChangeLookup(api: JonesActionsTransport["api"], now: () => number) {
  const cache = new Map<string, { expires: number; result: Promise<JonesChangeResult> }>();
  let active = 0;
  return (ref: string): Promise<JonesChangeResult> => {
    const cached = cache.get(ref);
    if (cached && now() < cached.expires) return cached.result;
    if (active >= 3) return Promise.resolve(unavailable);
    active++;
    const result = lookup(api, ref)
      .catch(() => unavailable)
      .finally(() => {
        active--;
      });
    const entry = { expires: Infinity, result };
    cache.set(ref, entry);
    if (cache.size > 64) cache.delete(cache.keys().next().value!);
    void result.then((value) => {
      entry.expires =
        now() + (value.status !== "ok" ? 10_000 : ref.startsWith("pr-") ? 3_600_000 : 60_000);
    });
    return result;
  };
}
