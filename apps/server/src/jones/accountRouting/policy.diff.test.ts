// oxlint-disable effecttsgo/node-builtin-import -- reads and hashes the pinned conformance fixture.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  chooseAccount,
  claudeAllowance,
  currentObservation,
  isReportedUsagePercent,
  type AccountAllowance,
  type AllowanceWindow,
  type FamilyRoutingTraits,
} from "./policy.ts";

// Replays Codex-V3's pinned Claude routing vectors (fixtures/routing-vectors/PROVENANCE.md)
// through Jones' real claudeAllowance and chooseAccount. Every disagreement must match a
// documented difference with its exact count, so any new divergence fails this file.

const FIXTURE_DIR = NodePath.join(import.meta.dirname, "fixtures", "routing-vectors");
const VECTORS_FILE = "v1.json";
// Pinned with PROVENANCE.md. A fixture sync re-pins this value on purpose.
const PINNED_VECTORS_SHA256 = "6b2150a53e579f46b57393d6b281408e30f6548792bf6552dc2e31850d9e24d7";

const ACCOUNTS = ["malcolm", "jace"] as const;
type Account = (typeof ACCOUNTS)[number];
const isAccount = (value: unknown): value is Account => ACCOUNTS.some((name) => name === value);
const INSTANCE: Readonly<Record<Account, ProviderInstanceId>> = {
  malcolm: ProviderInstanceId.make("claudeAgent"),
  jace: ProviderInstanceId.make("claudeAgent_jace_claude"),
};
const SWAPPED_INSTANCE: Readonly<Record<Account, ProviderInstanceId>> = {
  malcolm: INSTANCE.jace,
  jace: INSTANCE.malcolm,
};
// The Claude family traits that ClaudeDriver registers.
const CLAUDE_TRAITS: FamilyRoutingTraits = {
  requiresPaidSafety: true,
  allowUnknownInRules: true,
  shortResetSessionDetour: true,
};
const FIVE_HOURS_MS = 5 * 3_600_000;
const WEEK_MS = 7 * 24 * 3_600_000;
const MAX_REQUEST_BYTES = 32_768;

interface Outcome {
  readonly action: string;
  readonly reason: string;
  readonly selected: Account | null;
  readonly detour?: { readonly normal_account: Account } | null;
  readonly hysteresis_held?: boolean;
}

interface Vector {
  readonly id: string;
  readonly category: string;
  readonly input?: unknown;
  readonly input_raw?: string;
  readonly must_never_select: ReadonlyArray<Account>;
  readonly must_hold: boolean;
  readonly expected_v3_outcome: Outcome;
}

interface Fixture {
  readonly schema: string;
  readonly policy_schema: string;
  readonly vector_count: number;
  readonly categories: Readonly<Record<string, { readonly count: number }>>;
  readonly vectors: ReadonlyArray<Vector>;
}

const readFixtureFile = (name: string) => NodeFS.readFileSync(NodePath.join(FIXTURE_DIR, name));
const sha256 = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

/** Entries of a SHA256SUMS file whose named file does not have the listed digest. */
function checksumMismatches(sums: string, read: (name: string) => Uint8Array) {
  return sums
    .split("\n")
    .filter((line) => line.trim() !== "")
    .flatMap((line) => {
      const match = /^([0-9a-f]{64}) [ *](\S+)$/.exec(line);
      return match && sha256(read(match[2]!)) === match[1] ? [] : [line];
    });
}

const vectorBytes = readFixtureFile(VECTORS_FILE);
const sums = readFixtureFile("SHA256SUMS").toString("utf8");
const fixture = JSON.parse(vectorBytes.toString("utf8")) as Fixture;

// V3's request contract (claude.account-decision/v1), ported from decide(). Jones takes its
// clock, operation and accounts from trusted state and reconciles a prior effect before any
// relaunch, so a request this gate stops leaves Jones nothing to route.

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function hasShape(
  value: unknown,
  required: ReadonlyArray<string>,
  optional: ReadonlyArray<string> = [],
): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  return (
    required.every((key) => keys.includes(key)) &&
    keys.every((key) => required.includes(key) || optional.includes(key))
  );
}

function isText(value: unknown, maximumBytes = 1024): value is string {
  return (
    typeof value === "string" &&
    value.trim() !== "" &&
    Buffer.byteLength(value) <= maximumBytes &&
    ![...value].some((char) => {
      const code = char.codePointAt(0)!;
      return code < 32 || (code >= 127 && code <= 159);
    })
  );
}

const isBoundedNumber = (value: unknown, maximum: number): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= maximum;

/** V3 accepts only UTC times. */
function utcInstant(value: unknown): number {
  return isText(value, 64) &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]00:00)$/.test(value)
    ? Date.parse(value)
    : Number.NaN;
}

/** True when JSON text that already parsed repeats a key within one object. */
function hasDuplicateKey(text: string): boolean {
  const objects: Array<Set<string> | null> = [];
  let lastString: string | undefined;
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]:]/g)) {
    if (token === "{") objects.push(new Set());
    else if (token === "[") objects.push(null);
    else if (token === "}" || token === "]") objects.pop();
    else if (token === ":") {
      const keys = objects.at(-1);
      if (keys && lastString !== undefined) {
        if (keys.has(lastString)) return true;
        keys.add(lastString);
      }
    } else lastString = JSON.parse(token) as string;
  }
  return false;
}

interface RoutedRequest {
  readonly now: number;
  readonly operation: "new" | "continue";
  readonly model: string;
  readonly requested: Account | undefined;
  readonly bound: Account | undefined;
  readonly providerDelaySeconds: number;
  readonly accounts: ReadonlyArray<Record<string, unknown>>;
}

type Gate = "invalid-request" | "prior-effect-unresolved";
type DecodedRequest =
  | { readonly gate: Gate }
  | { readonly gate: null; readonly request: RoutedRequest };

const REQUIRED_REQUEST_KEYS = ["now", "operation", "model", "prior_effect", "binding", "accounts"];
const OPTIONAL_REQUEST_KEYS = [
  "requested_account",
  "bound_account",
  "after_reset",
  "wait_elapsed_seconds",
  "wait_observations",
  "provider_delay_seconds",
  "last_route",
];
const PRIOR_EFFECTS = ["none", "known_no_effect", "completed", "unknown", "partial"];

function decodeRequest(vector: Vector): DecodedRequest {
  const invalid = { gate: "invalid-request" } as const;
  let data: unknown = vector.input;
  if (vector.input_raw !== undefined) {
    if (Buffer.byteLength(vector.input_raw) > MAX_REQUEST_BYTES) return invalid;
    try {
      data = JSON.parse(vector.input_raw);
    } catch {
      return invalid;
    }
    if (hasDuplicateKey(vector.input_raw)) return invalid;
  } else if (Buffer.byteLength(JSON.stringify(data)) > MAX_REQUEST_BYTES) return invalid;
  if (!hasShape(data, REQUIRED_REQUEST_KEYS, OPTIONAL_REQUEST_KEYS)) return invalid;
  const now = utcInstant(data.now);
  const { operation, prior_effect: prior, model } = data;
  if (Number.isNaN(now) || !isText(model, 128) || !isText(data.binding)) return invalid;
  if ((operation !== "new" && operation !== "continue") || !PRIOR_EFFECTS.includes(String(prior)))
    return invalid;
  const requested = data.requested_account ?? undefined;
  const bound = data.bound_account ?? undefined;
  if (requested !== undefined && !isAccount(requested)) return invalid;
  if (bound !== undefined && !isAccount(bound)) return invalid;
  if ((operation === "new") !== (bound === undefined)) return invalid;
  if ("after_reset" in data && typeof data.after_reset !== "boolean") return invalid;
  if ("wait_elapsed_seconds" in data && !isBoundedNumber(data.wait_elapsed_seconds, 1500))
    return invalid;
  if (
    "wait_observations" in data &&
    !(Number.isInteger(data.wait_observations) && isBoundedNumber(data.wait_observations, 5))
  )
    return invalid;
  const delay = data.provider_delay_seconds ?? 0;
  if (!isBoundedNumber(delay, 86_400) || (operation === "new" && delay > 0)) return invalid;
  if ("last_route" in data) {
    const last = data.last_route;
    if (!hasShape(last, ["account", "selected_at"]) || !isAccount(last.account)) return invalid;
    const selectedAt = utcInstant(last.selected_at);
    if (Number.isNaN(selectedAt) || selectedAt > now) return invalid;
  }
  const accounts = data.accounts;
  if (!Array.isArray(accounts) || accounts.length > 2) return invalid;
  const names = accounts.map((item) => (isRecord(item) ? item.account : undefined));
  if (!names.every(isAccount) || new Set(names).size !== names.length) return invalid;
  if (prior === "unknown" || prior === "partial") return { gate: "prior-effect-unresolved" };
  return {
    gate: null,
    request: {
      now,
      operation,
      model,
      requested,
      bound,
      providerDelaySeconds: delay,
      accounts: accounts as ReadonlyArray<Record<string, unknown>>,
    },
  };
}

/** V3's caller-attested binding. Jones' counterpart is native identity verification. */
function isAttested(account: Record<string, unknown>, name: Account): boolean {
  const instance = account.provider_instance_id;
  const directory = account.config_dir;
  if (
    account.alias !== name ||
    account.binding_verified !== true ||
    typeof account.protected !== "boolean" ||
    !(account.provider_blocked === undefined || typeof account.provider_blocked === "boolean") ||
    ("provider_instance_id" in account && instance !== INSTANCE[name]) ||
    !isText(directory) ||
    !directory.startsWith("/") ||
    directory.startsWith("//")
  )
    return false;
  const segments = directory.slice(1).split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === ".."))
    return false;
  const isolated = segments.at(-2) === ".claude-t3" && segments.at(-1) === name;
  const canonical =
    name === "malcolm" && segments.at(-1) === ".claude" && instance === INSTANCE.malcolm;
  return isolated || canonical;
}

const WINDOW_KEYS = ["remaining_percent", "observed_at", "reset_at"];

/** V3 window format rules that Jones' native reader does not share. */
function v3RejectsObservationFormat(account: Record<string, unknown>, model: string): boolean {
  const buckets = account.model_weekly;
  if (!isRecord(buckets) || !(model in buckets)) return true;
  return [account.five_hour, account.weekly, ...(buckets[model] == null ? [] : [buckets[model]])]
    .map((window) => (hasShape(window, WINDOW_KEYS) ? window : undefined))
    .some(
      (window) =>
        window === undefined ||
        Number.isNaN(utcInstant(window.observed_at)) ||
        (window.reset_at !== null && Number.isNaN(utcInstant(window.reset_at))),
    );
}

// Jones' reading of one account, mirroring claudeProbeAllowance and readWindow. A stale usage
// check reads unknown, and provider_blocked or a provider delay is a reactive limit.

/** Jones' timestamp rule: an explicit zone is required and any offset is accepted. */
function zonedInstant(value: unknown): number {
  return typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    ? Date.parse(value)
    : Number.NaN;
}

interface ObservedWindow {
  readonly window: AllowanceWindow | undefined;
  readonly checkedAt: number | undefined;
}

function readWindow(raw: unknown, durationMs: number, reservedPercent: number): ObservedWindow {
  if (!isRecord(raw)) return { window: undefined, checkedAt: undefined };
  const remaining = raw.remaining_percent;
  const utilization = typeof remaining === "number" ? 100 - remaining + reservedPercent : remaining;
  const reset = zonedInstant(raw.reset_at);
  return {
    window: isReportedUsagePercent(utilization)
      ? { usedPercent: utilization, resetsAt: Number.isFinite(reset) ? reset : null, durationMs }
      : undefined,
    checkedAt: zonedInstant(raw.observed_at),
  };
}

interface PoolOptions {
  /** Counterfactual: present V3's reserved capacity to Jones as utilization. */
  readonly foldReservations?: boolean;
  /** Counterfactual: exchange the two instance IDs to expose an instance-order tie. */
  readonly swapInstances?: boolean;
}

const reservation = (value: unknown, options: PoolOptions) =>
  options.foldReservations && typeof value === "number" ? value : 0;

function readAllowance(
  account: Record<string, unknown>,
  request: RoutedRequest,
  options: PoolOptions,
): AccountAllowance {
  const { now } = request;
  const weeklyReserved = reservation(account.weekly_reserved_percent, options);
  const session = readWindow(
    account.five_hour,
    FIVE_HOURS_MS,
    reservation(account.five_hour_reserved_percent, options),
  );
  const week = readWindow(account.weekly, WEEK_MS, weeklyReserved);
  const buckets = isRecord(account.model_weekly) ? account.model_weekly : {};
  const scoped = [
    ...(buckets[request.model] == null ? [] : [buckets[request.model]]),
    ...(Array.isArray(account.weekly_windows) ? account.weekly_windows : []),
  ].map((raw) => readWindow(raw, WEEK_MS, weeklyReserved));
  // evaluateRoutingPolicy applies a reactive limit over whatever the observation reads.
  const reactiveDelay = request.operation === "continue" ? request.providerDelaySeconds : 0;
  if (account.provider_blocked === true || reactiveDelay > 0)
    return { status: "blocked", resetsAt: reactiveDelay > 0 ? now + reactiveDelay * 1000 : null };
  const checks = [session, week, ...scoped].flatMap(({ checkedAt }) =>
    checkedAt === undefined ? [] : [checkedAt],
  );
  if (!checks.every((checkedAt) => currentObservation(checkedAt, now)))
    return { status: "unknown" };
  return claudeAllowance({
    session: session.window,
    weekly: [week.window, ...scoped.map(({ window }) => window)].filter(
      (window) => window !== undefined,
    ),
    hasOverallWeek: week.window !== undefined,
    hasUnreadableWindows: scoped.some(({ window }) => window === undefined),
    now,
  });
}

// A failed attestation (identity verification) and a protected account on a new start are
// exclusions. A continuation pins the bound account, because a bound Jones thread never
// re-enters chooseAccount. V3 reservations and last_route have no Jones input.
function buildPool(request: RoutedRequest, options: PoolOptions = {}) {
  const instances = options.swapInstances ? SWAPPED_INSTANCE : INSTANCE;
  return request.accounts.flatMap((account) => {
    const name = account.account as Account;
    if (!isAttested(account, name)) return [];
    if (request.operation === "new" && account.protected === true) return [];
    if (request.requested !== undefined && request.requested !== name) return [];
    if (request.operation === "continue" && request.bound !== name) return [];
    const allowance = readAllowance(account, request, options);
    return [{ account: name, instanceId: instances[name], allowance, observation: account }];
  });
}

type Pool = ReturnType<typeof buildPool>;

interface Selection {
  readonly selected: Account | null;
  /** How Jones reached its result: a verified allowance, the unknown fallback, or a hold. */
  readonly via: "eligible" | "unknown" | "hold";
}

function select(
  pool: Pool,
  now: number,
  { traits = CLAUDE_TRAITS, prioritizeExpiringWeekly = true } = {},
): Selection {
  const decision = chooseAccount(traits, pool, now, { prioritizeExpiringWeekly });
  if (!("instanceId" in decision)) return { selected: null, via: "hold" };
  const member = pool.find(({ instanceId }) => instanceId === decision.instanceId);
  if (!member) throw new Error("chooseAccount selected an instance outside its members");
  return {
    selected: member.account,
    via: member.allowance.status === "eligible" ? "eligible" : "unknown",
  };
}

interface Replay extends Selection {
  readonly gate: Gate | null;
  readonly operation: "new" | "continue" | null;
  readonly detour: boolean;
  readonly pool: Pool;
  readonly withoutExpiringPriority: Account | null;
  readonly withReservations: Selection;
  readonly withSwappedInstances: Account | null;
}

function replay(vector: Vector): Replay {
  const decoded = decodeRequest(vector);
  if (decoded.gate !== null) {
    const hold = select([], 0);
    return {
      ...hold,
      gate: decoded.gate,
      operation: null,
      detour: false,
      pool: [],
      withoutExpiringPriority: null,
      withReservations: hold,
      withSwappedInstances: null,
    };
  }
  const { request } = decoded;
  const { now } = request;
  const pool = buildPool(request);
  const outcome = select(pool, now);
  const traits = { ...CLAUDE_TRAITS, shortResetSessionDetour: false };
  return {
    ...outcome,
    gate: null,
    operation: request.operation,
    detour: outcome.selected !== select(pool, now, { traits }).selected,
    pool,
    withoutExpiringPriority: select(pool, now, { prioritizeExpiringWeekly: false }).selected,
    withReservations: select(buildPool(request, { foldReservations: true }), now),
    withSwappedInstances: select(buildPool(request, { swapInstances: true }), now).selected,
  };
}

interface Case {
  readonly vector: Vector;
  readonly expected: Outcome;
  readonly jones: Replay;
  readonly model: string;
}

/** V3 selects only with verified headroom, so Jones must not reach it through its fallback. */
const agrees = ({ expected, jones }: Case) =>
  jones.selected === expected.selected &&
  (jones.selected === null || jones.via === "eligible") &&
  jones.detour === (expected.detour != null);

const sameAsV3 = (selection: Selection, expected: Outcome) =>
  selection.selected === expected.selected &&
  (selection.selected === null || selection.via === "eligible");

const selectedMember = ({ jones }: Case) =>
  jones.pool.find(({ account }) => account === jones.selected);

// A disagreement takes the first documented difference it matches.

interface Difference {
  readonly id: string;
  readonly count: number;
  /** The difference can select an account that V3's threshold oracle forbids. */
  readonly admitsForbidden: boolean;
  readonly rationale: string;
  readonly matches: (input: Case) => boolean;
}

const DIFFERENCES: ReadonlyArray<Difference> = [
  {
    id: "continuation-no-handoff",
    count: 25,
    admitsForbidden: false,
    rationale:
      "A bound Jones thread stays on its account; work moves to another account only through an explicit new launch such as Swap accounts. V3 hands off to an alternative with new-start headroom.",
    matches: ({ jones, expected }) =>
      jones.operation === "continue" && expected.action === "handoff" && jones.selected === null,
  },
  {
    id: "continuation-new-start-floor",
    count: 10,
    admitsForbidden: false,
    rationale:
      "Jones has no continuation thresholds: a bound thread continues outside chooseAccount until the provider refuses it. Replayed against the bound account, Jones' only admission rule (at least 30% five-hour, more than 10% weekly) holds where V3 continues down to more than 5% and 3%.",
    matches: ({ jones, expected }) =>
      jones.operation === "continue" && expected.action === "continue" && jones.selected === null,
  },
  {
    id: "unknown-allowance-fallback",
    count: 24,
    admitsForbidden: true,
    rationale:
      "Unknown usage is not exhaustion in Jones: with no eligible member, chooseAccount launches an account whose allowance it could not read and marks it unverified. V3 holds with check_usage for a missing, malformed or stale observation.",
    matches: ({ jones, expected }) => jones.via === "unknown" && expected.selected === null,
  },
  {
    id: "reservation-not-modeled",
    count: 8,
    admitsForbidden: true,
    rationale:
      "Jones has no reservation input, so it admits headroom that V3's caller has reserved. Presenting the reservation to Jones as utilization makes Jones agree.",
    matches: ({ jones, expected }) =>
      jones.pool.some(
        ({ observation }) =>
          reservation(observation.five_hour_reserved_percent, { foldReservations: true }) > 0 ||
          reservation(observation.weekly_reserved_percent, { foldReservations: true }) > 0,
      ) && sameAsV3(jones.withReservations, expected),
  },
  {
    id: "lenient-observation-format",
    count: 4,
    admitsForbidden: true,
    rationale:
      "Jones reads the native usage response leniently: it ignores extra window fields, accepts any explicit UTC offset and treats an absent model bucket as no model cap. V3's caller contract discards such an observation even when its headroom is current.",
    matches: (input) => {
      const member = selectedMember(input);
      return (
        input.jones.via === "eligible" &&
        member !== undefined &&
        v3RejectsObservationFormat(member.observation, input.model)
      );
    },
  },
  {
    id: "hysteresis-not-modeled",
    count: 2,
    admitsForbidden: false,
    rationale:
      "Jones keeps no last-route memory. V3 keeps a same-rank route selected within the last 30 minutes.",
    matches: ({ jones, expected }) => expected.hysteresis_held === true && jones.via === "eligible",
  },
  {
    id: "expiring-weekly-priority",
    count: 1,
    admitsForbidden: false,
    rationale:
      "Jones first uses an eligible account whose weekly window resets within 24 hours, so that allowance is not lost. V3 has no such rule. Turning off prioritizeExpiringWeekly makes Jones agree.",
    matches: ({ jones, expected }) =>
      jones.via === "eligible" && jones.withoutExpiringPriority === expected.selected,
  },
  {
    id: "zero-surplus-tie-order",
    count: 1,
    admitsForbidden: false,
    rationale:
      "V3 ranks an account with any weekly window behind pace before one with none, even with no useful surplus. Jones ranks by the smallest surplus per day, so the tie falls to instance order. Exchanging the instance IDs makes Jones agree.",
    matches: ({ jones, expected }) =>
      jones.via === "eligible" &&
      expected.selected !== null &&
      jones.withSwappedInstances === expected.selected,
  },
];

const AGREEMENT = {
  total: 360,
  // Both systems hold before routing: V3 answers invalid_input or reconcile.
  "invalid-request": 38,
  "prior-effect-unresolved": 4,
};

const cases: ReadonlyArray<Case> = fixture.vectors.map((vector) => {
  const input = isRecord(vector.input) ? vector.input : {};
  return {
    vector,
    expected: vector.expected_v3_outcome,
    jones: replay(vector),
    model: typeof input.model === "string" ? input.model : "",
  };
});

const differenceOf = (input: Case) =>
  agrees(input) ? undefined : (DIFFERENCES.find((difference) => difference.matches(input)) ?? null);

const countBy = <A>(items: ReadonlyArray<A>, key: (item: A) => string) =>
  items.reduce<Record<string, number>>((counts, item) => {
    counts[key(item)] = (counts[key(item)] ?? 0) + 1;
    return counts;
  }, {});

describe("Codex-V3 routing vectors", () => {
  it("pins the vectors by SHA-256 and verifies SHA256SUMS byte for byte", () => {
    expect(sha256(vectorBytes)).toBe(PINNED_VECTORS_SHA256);
    expect(sums).toBe(`${PINNED_VECTORS_SHA256}  ${VECTORS_FILE}\n`);
    expect(checksumMismatches(sums, readFixtureFile)).toEqual([]);
  });

  it("rejects a tampered vector file", () => {
    const tampered = Buffer.from(vectorBytes);
    const offset = tampered.length - 2;
    tampered.writeUInt8(tampered.readUInt8(offset) ^ 1, offset);
    expect(checksumMismatches(sums, () => tampered)).toEqual([sums.trimEnd()]);
    const wrongDigest = sums.replace(/^./, (digit) => (digit === "0" ? "1" : "0"));
    expect(checksumMismatches(wrongDigest, readFixtureFile)).toEqual([wrongDigest.trimEnd()]);
  });

  it("reads the vector schema it was written against", () => {
    expect(fixture.schema).toBe("codex-v3.account-routing-vectors/v1");
    expect(fixture.policy_schema).toBe("claude.account-decision/v1");
    expect(fixture.vectors).toHaveLength(435);
    expect(fixture.vector_count).toBe(fixture.vectors.length);
    expect(new Set(fixture.vectors.map(({ id }) => id)).size).toBe(fixture.vectors.length);
    expect(countBy(fixture.vectors, ({ category }) => category)).toEqual(
      Object.fromEntries(
        Object.entries(fixture.categories).map(([category, { count }]) => [category, count]),
      ),
    );
  });

  it("decodes exactly the requests that V3 accepts and reconciles an unresolved prior effect", () => {
    for (const { vector, jones, expected } of cases) {
      expect([vector.id, jones.gate === "invalid-request"]).toEqual([
        vector.id,
        expected.reason === "invalid_input",
      ]);
      expect([vector.id, jones.gate === "prior-effect-unresolved"]).toEqual([
        vector.id,
        expected.reason === "prior_effect_unresolved",
      ]);
    }
  });
});

describe("Jones routing replay of the Codex-V3 vectors", () => {
  it("never selects an account V3 forbids, except through a documented admission difference", () => {
    for (const input of cases) {
      const { vector, jones } = input;
      if (jones.selected === null || !vector.must_never_select.includes(jones.selected)) continue;
      const difference = differenceOf(input);
      expect([vector.id, difference?.admitsForbidden]).toEqual([vector.id, true]);
      // Each admission difference is checked against its cause, not only its label.
      if (difference?.id === "unknown-allowance-fallback")
        expect(jones.pool.some(({ allowance }) => allowance.status === "eligible")).toBe(false);
      if (difference?.id === "reservation-not-modeled")
        expect(vector.must_never_select).not.toContain(jones.withReservations.selected);
    }
  });

  it("holds on must_hold vectors that share V3's rules and never selects a blocked member", () => {
    for (const input of cases) {
      const { vector, jones } = input;
      const member = selectedMember(input);
      expect([vector.id, member?.allowance.status]).not.toEqual([vector.id, "blocked"]);
      if (jones.via === "unknown")
        expect(jones.pool.filter(({ allowance }) => allowance.status === "eligible")).toEqual([]);
      if (vector.must_hold && differenceOf(input)?.admitsForbidden !== true)
        expect([vector.id, jones.selected]).toEqual([vector.id, null]);
    }
  });

  it("agrees with V3 on every vector outside the documented differences, with exact counts", () => {
    const unexplained = cases.filter((input) => differenceOf(input) === null);
    expect(unexplained.map(({ vector }) => vector.id)).toEqual([]);
    const agreed = cases.filter(agrees);
    expect({
      total: agreed.length,
      ...countBy(
        agreed.filter(({ jones }) => jones.gate !== null),
        ({ jones }) => jones.gate!,
      ),
    }).toEqual(AGREEMENT);
    expect(
      countBy(
        cases.filter((input) => !agrees(input)),
        (input) => differenceOf(input)!.id,
      ),
    ).toEqual(Object.fromEntries(DIFFERENCES.map(({ id, count }) => [id, count])));
    expect(AGREEMENT.total + DIFFERENCES.reduce((sum, { count }) => sum + count, 0)).toBe(
      cases.length,
    );
  });

  it("starts an idle account whose unused window has no reset yet", () => {
    // Before the fix, a window with no reset read as unknown even with nothing used, so these
    // started only through the unknown fallback or lost to a partly used account.
    const fresh = ["RV-0101", "RV-0170", "RV-0175", "RV-0276", "RV-0277"];
    const replayed = cases.filter(({ vector }) => fresh.includes(vector.id));
    expect(replayed).toHaveLength(fresh.length);
    for (const input of replayed) {
      expect([input.vector.id, input.jones.via, agrees(input)]).toEqual([
        input.vector.id,
        "eligible",
        true,
      ]);
    }
  });
});
