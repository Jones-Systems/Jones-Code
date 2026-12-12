import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  type ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import { PullRequestCheckObservation } from "./pullRequestCheckObservation.ts";
import { WaitPrimary } from "./threadWait.ts";

/**
 * Progress tripwires report that a thread keeps repeating work without advancing. They only
 * report: a tripwire never cancels, resumes, merges or sends. Every input below carries IDs,
 * counts, hashes, timestamps and states, never titles, message bodies or diff text.
 */

/** TW-1 to TW-4, in this order. */
export const TripwireKind = Schema.Literals([
  // TW-1: consecutive red heads, or reruns of one head, without a green required gate.
  "ci_review_streak",
  // TW-2: repeated delegate_task admissions of one scope within the window.
  "redelegation",
  // TW-3: active runtime since the last advance, calm waits and rate-limit pauses excluded.
  "stalled_advance",
  // TW-4: non-awaited agent message round trips between two threads with no advance.
  "message_cycle",
]);
export type TripwireKind = typeof TripwireKind.Type;

export const TripwireLevel = Schema.Literals(["clear", "advised", "open"]);
export type TripwireLevel = typeof TripwireLevel.Type;

/** Whether the inputs could see what the tripwire measures. An unknown basis never trips. */
export const TripwireBasis = Schema.Literals(["observed", "unknown"]);
export type TripwireBasis = typeof TripwireBasis.Type;

/** Open at the threshold, advised one short of it, clear below. */
export const tripwireLevelFor = (count: number, threshold: number): TripwireLevel =>
  count >= threshold ? "open" : threshold >= 2 && count >= threshold - 1 ? "advised" : "clear";

/**
 * What one tripwire is about within its thread and kind, built from IDs and hashes only:
 * `pr:<pull request id>`, `scope:<scope key>`, `active_clock` or `peer:<thread id>`.
 */
export const TripwireSubjectKey = TrimmedNonEmptyString;

export const ProgressTripwire = Schema.Struct({
  kind: TripwireKind,
  level: TripwireLevel,
  threadId: ThreadId,
  subjectKey: TripwireSubjectKey,
  /** Red heads or reruns, admissions, whole active intervals, or round trips. */
  count: NonNegativeInt,
  threshold: PositiveInt,
  /** When the counted streak began. With nothing counted, the last reset or the evaluation time. */
  since: IsoDateTime,
  /**
   * The latest observed advance: a green required gate for TW-1, otherwise the thread's (or for
   * TW-4 either thread's) latest advance. TW-1, TW-3 and TW-4 restart from it; TW-2 only reports it.
   */
  lastAdvanceAt: Schema.NullOr(IsoDateTime),
  basis: TripwireBasis,
}).check(
  Schema.makeFilter((tripwire) => {
    if (tripwire.basis === "unknown") {
      return tripwire.level === "clear" ? true : "A tripwire without an observed basis is clear.";
    }
    return tripwire.level === tripwireLevelFor(tripwire.count, tripwire.threshold)
      ? true
      : "The level must follow from the count and threshold.";
  }),
);
export type ProgressTripwire = typeof ProgressTripwire.Type;

/** Waits that W18 treats as calm: nobody has to act, so they never run the TW-3 clock. */
export const TripwireCalmWait = WaitPrimary.pick([
  "waiting_on_children",
  "waiting_on_ci",
  "paused_rate_limit",
]);
export type TripwireCalmWait = typeof TripwireCalmWait.Type;

/** An opaque identifier chosen by the source, such as a task, run or message ID. */
export const TripwireSourceId = TrimmedNonEmptyString.check(Schema.isMaxLength(256));

/** Lowercase SHA-256 hex. Only the digest of a scope is ever stored or compared. */
export const TripwireScopeKey = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)).pipe(
  Schema.brand("TripwireScopeKey"),
);
export type TripwireScopeKey = typeof TripwireScopeKey.Type;

/** One run of the required gate on a head. A rerun of the same head has a higher attempt. */
export const TripwireCheckRun = Schema.Struct({
  headSha: PullRequestCheckObservation.fields.headSha,
  attempt: PositiveInt,
  requiredState: PullRequestCheckObservation.fields.requiredState,
  observedAt: IsoDateTime,
});
export type TripwireCheckRun = typeof TripwireCheckRun.Type;

export const TripwirePullRequestObservations = Schema.Struct({
  pullRequestId: TripwireSourceId,
  basis: TripwireBasis,
  runs: Schema.Array(TripwireCheckRun),
});
export type TripwirePullRequestObservations = typeof TripwirePullRequestObservations.Type;

export const TripwireDelegationAdmission = Schema.Struct({
  taskId: TripwireSourceId,
  scopeKey: TripwireScopeKey,
  admittedAt: IsoDateTime,
});
export type TripwireDelegationAdmission = typeof TripwireDelegationAdmission.Type;

/** Evidence that a thread moved forward. A checkpoint that changed nothing is not an advance. */
export const TripwireAdvance = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("checkpoint_diff"),
    checkpointId: TripwireSourceId,
    at: IsoDateTime,
    filesChanged: NonNegativeInt,
    linesAdded: NonNegativeInt,
    linesRemoved: NonNegativeInt,
  }),
  Schema.Struct({
    kind: Schema.Literal("pr_head_change"),
    pullRequestId: TripwireSourceId,
    headSha: PullRequestCheckObservation.fields.headSha,
    at: IsoDateTime,
  }),
  Schema.Struct({
    kind: Schema.Literals(["child_result_accepted", "result_request_fulfilled", "inbox_answer"]),
    sourceId: TripwireSourceId,
    at: IsoDateTime,
  }),
]);
export type TripwireAdvance = typeof TripwireAdvance.Type;

/** A null end means still open at the evaluation time. */
export const TripwireRunSpan = Schema.Struct({
  runId: TripwireSourceId,
  startedAt: IsoDateTime,
  endedAt: Schema.NullOr(IsoDateTime),
});
export type TripwireRunSpan = typeof TripwireRunSpan.Type;

export const TripwireWaitSpan = Schema.Struct({
  primary: WaitPrimary,
  since: IsoDateTime,
  until: Schema.NullOr(IsoDateTime),
});
export type TripwireWaitSpan = typeof TripwireWaitSpan.Type;

/** A provider rate-limit pause inside a run, whether or not the thread wait shows it. */
export const TripwirePauseSpan = Schema.Struct({
  reason: Schema.Literal("rate_limit"),
  since: IsoDateTime,
  until: Schema.NullOr(IsoDateTime),
});
export type TripwirePauseSpan = typeof TripwirePauseSpan.Type;

/** An mcp_agent message this thread sent. Awaited sends belong to RC-15, not TW-4. */
export const TripwireAgentMessage = Schema.Struct({
  messageId: TripwireSourceId,
  toThreadId: ThreadId,
  sentAt: IsoDateTime,
  awaited: Schema.Boolean,
});
export type TripwireAgentMessage = typeof TripwireAgentMessage.Type;

/** What the sources saw for one thread. An absent section was not observed. */
export const TripwireThreadObservations = Schema.Struct({
  threadId: ThreadId,
  advances: Schema.optionalKey(
    Schema.Struct({ basis: TripwireBasis, items: Schema.Array(TripwireAdvance) }),
  ),
  pullRequests: Schema.optionalKey(Schema.Array(TripwirePullRequestObservations)),
  delegations: Schema.optionalKey(
    Schema.Struct({ basis: TripwireBasis, admissions: Schema.Array(TripwireDelegationAdmission) }),
  ),
  runtime: Schema.optionalKey(
    Schema.Struct({
      basis: TripwireBasis,
      runs: Schema.Array(TripwireRunSpan),
      waits: Schema.Array(TripwireWaitSpan),
      pauses: Schema.Array(TripwirePauseSpan),
    }),
  ),
  agentMessages: Schema.optionalKey(
    Schema.Struct({ basis: TripwireBasis, sent: Schema.Array(TripwireAgentMessage) }),
  ),
});
export type TripwireThreadObservations = typeof TripwireThreadObservations.Type;

export const EvaluateTripwiresInput = Schema.Struct({
  now: IsoDateTime,
  threads: Schema.Array(TripwireThreadObservations),
});
export type EvaluateTripwiresInput = typeof EvaluateTripwiresInput.Type;

/** The only effects a tripwire may refuse: an exact repeat of a delegation or of a CI run. */
export const TripwireRepeatedEffect = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("delegate_task"),
    threadId: ThreadId,
    scopeKey: TripwireScopeKey,
  }),
  Schema.Struct({
    kind: Schema.Literal("ci_rerun"),
    threadId: ThreadId,
    pullRequestId: TripwireSourceId,
    headSha: PullRequestCheckObservation.fields.headSha,
  }),
]);
export type TripwireRepeatedEffect = typeof TripwireRepeatedEffect.Type;

export const TripwireRefusalMode = Schema.Literals(["off", "refuse_repeat"]);
export type TripwireRefusalMode = typeof TripwireRefusalMode.Type;

const isOpenObserved = (tripwire: ProgressTripwire) =>
  tripwire.level === "open" && tripwire.basis === "observed";

/**
 * The answer for one proposed repeat. A refusal always names its explicit override, and an
 * override is always honored; neither is ever more than this one effect.
 */
export const TripwireEffectDecision = Schema.Union([
  Schema.Struct({
    outcome: Schema.Literal("admitted"),
    tripwire: Schema.NullOr(ProgressTripwire),
  }),
  Schema.Struct({
    outcome: Schema.Literal("admitted_by_override"),
    tripwire: ProgressTripwire,
  }),
  Schema.Struct({
    outcome: Schema.Literal("refused"),
    tripwire: ProgressTripwire,
    overridePath: Schema.Literal("explicit_override"),
  }),
]).check(
  Schema.makeFilter((decision) =>
    decision.outcome === "admitted" || isOpenObserved(decision.tripwire)
      ? true
      : "Only an open tripwire with an observed basis refuses or needs an override.",
  ),
);
export type TripwireEffectDecision = typeof TripwireEffectDecision.Type;

/** One tripwire that entered `open` and has not been seen clear since. */
export const TripwireEpisode = Schema.Struct({
  threadId: ThreadId,
  kind: TripwireKind,
  subjectKey: TripwireSubjectKey,
  openedAt: IsoDateTime,
});
export type TripwireEpisode = typeof TripwireEpisode.Type;

/** The single inbox item an episode may raise, at its transition into `open`. */
export const TripwireImpactFrame = Schema.Struct({
  tripwire: ProgressTripwire,
  openedAt: IsoDateTime,
}).check(
  Schema.makeFilter((frame) =>
    isOpenObserved(frame.tripwire) ? true : "An Impact Frame is raised only by an open tripwire.",
  ),
);
export type TripwireImpactFrame = typeof TripwireImpactFrame.Type;

export const tripwireEpisodeKey = (tripwire: {
  readonly threadId: ThreadId;
  readonly kind: TripwireKind;
  readonly subjectKey: string;
}): string => `${tripwire.threadId}\u0000${tripwire.kind}\u0000${tripwire.subjectKey}`;

export const SCOPE_KEY_TASK_PREFIX_LENGTH = 160;

/** NFKC, lowercase, single spaces, then the first 160 code points. */
export const normalizeScopeTaskPrefix = (task: string): string =>
  Array.from(task.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim())
    .slice(0, SCOPE_KEY_TASK_PREFIX_LENGTH)
    .join("")
    .trimEnd();

/** An explicit scope key wins; otherwise the task's normalized prefix stands in for it. */
export type TripwireScopeSubject =
  | { readonly explicitScopeKey: string }
  | { readonly task: string };

const normalizeScopeTarget = (target: string): string => {
  const trimmed = target.trim().replace(/^refs\/heads\//u, "");
  const withoutTrailing = trimmed.replace(/\/+$/u, "");
  return withoutTrailing === "" && trimmed !== "" ? "/" : withoutTrailing;
};

/**
 * The digest that identifies one delegated scope. Inputs are normalized and length-prefixed by
 * JSON encoding, so neither the task text nor its prefix is kept anywhere.
 */
export const deriveScopeKey = (
  projectId: ProjectId | string,
  targetBranchOrWorktree: string,
  role: string,
  explicitScopeKeyOrTask: TripwireScopeSubject,
): TripwireScopeKey => {
  const subject =
    "explicitScopeKey" in explicitScopeKeyOrTask
      ? ["explicit", explicitScopeKeyOrTask.explicitScopeKey.trim()]
      : ["task", normalizeScopeTaskPrefix(explicitScopeKeyOrTask.task)];
  const preimage = JSON.stringify([
    "t3.tripwire-scope/v1",
    projectId.trim(),
    normalizeScopeTarget(targetBranchOrWorktree),
    role.trim().toLowerCase(),
    ...subject,
  ]);
  return TripwireScopeKey.make(tripwireSha256Hex(preimage));
};

// SHA-256 (FIPS 180-4) over UTF-8. Contracts also load in browsers and React Native, where no
// synchronous platform digest exists.
const SHA256_ROUND_CONSTANTS = Uint32Array.from([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotateRight = (word: number, bits: number) => (word >>> bits) | (word << (32 - bits));

export const tripwireSha256Hex = (text: string): string => {
  const message = new TextEncoder().encode(text);
  const blocksLength = Math.ceil((message.length + 9) / 64) * 64;
  const padded = new Uint8Array(blocksLength);
  padded.set(message);
  padded[message.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(blocksLength - 8, Math.floor(message.length / 0x20000000));
  view.setUint32(blocksLength - 4, (message.length * 8) >>> 0);

  const hash = Uint32Array.from([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const schedule = new Uint32Array(64);
  for (let offset = 0; offset < blocksLength; offset += 64) {
    for (let index = 0; index < 16; index++) schedule[index] = view.getUint32(offset + index * 4);
    for (let index = 16; index < 64; index++) {
      const early = schedule[index - 15]!;
      const late = schedule[index - 2]!;
      const sigma0 = rotateRight(early, 7) ^ rotateRight(early, 18) ^ (early >>> 3);
      const sigma1 = rotateRight(late, 17) ^ rotateRight(late, 19) ^ (late >>> 10);
      schedule[index] = schedule[index - 16]! + sigma0 + schedule[index - 7]! + sigma1;
    }
    let a = hash[0]!;
    let b = hash[1]!;
    let c = hash[2]!;
    let d = hash[3]!;
    let e = hash[4]!;
    let f = hash[5]!;
    let g = hash[6]!;
    let h = hash[7]!;
    for (let index = 0; index < 64; index++) {
      const sum1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const choice = (e & f) ^ (~e & g);
      const first = (h + sum1 + choice + SHA256_ROUND_CONSTANTS[index]! + schedule[index]!) >>> 0;
      const sum0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const second = (sum0 + majority) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + first) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (first + second) >>> 0;
    }
    hash[0] = hash[0]! + a;
    hash[1] = hash[1]! + b;
    hash[2] = hash[2]! + c;
    hash[3] = hash[3]! + d;
    hash[4] = hash[4]! + e;
    hash[5] = hash[5]! + f;
    hash[6] = hash[6]! + g;
    hash[7] = hash[7]! + h;
  }
  return Array.from(hash, (word) => word.toString(16).padStart(8, "0")).join("");
};
