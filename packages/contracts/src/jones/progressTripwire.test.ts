// oxlint-disable effecttsgo/node-builtin-import -- Check the portable SHA-256 against the platform digest.
import * as NodeCrypto from "node:crypto";

import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import type * as SchemaAST from "effect/SchemaAST";

import { ProjectId, ThreadId } from "../baseSchemas.ts";
import {
  EvaluateTripwiresInput,
  ProgressTripwire,
  SCOPE_KEY_TASK_PREFIX_LENGTH,
  TripwireBasis,
  TripwireCalmWait,
  TripwireEffectDecision,
  TripwireImpactFrame,
  TripwireKind,
  TripwireLevel,
  TripwireRepeatedEffect,
  TripwireScopeKey,
  deriveScopeKey,
  normalizeScopeTaskPrefix,
  tripwireEpisodeKey,
  tripwireLevelFor,
  tripwireSha256Hex,
} from "./progressTripwire.ts";
import { Obligation, WaitPrimary } from "./threadWait.ts";

const decodeTripwire = Schema.decodeUnknownSync(ProgressTripwire);
const decodeDecision = Schema.decodeUnknownSync(TripwireEffectDecision);
const decodeFrame = Schema.decodeUnknownSync(TripwireImpactFrame);
const isObligation = Schema.is(Obligation);
const isScopeKey = Schema.is(TripwireScopeKey);

const THREAD = ThreadId.make("thread-a");
const tripwire = (overrides: Partial<ProgressTripwire> = {}): ProgressTripwire => ({
  kind: "ci_review_streak",
  level: "open",
  threadId: THREAD,
  subjectKey: "pr:Jones-Systems/Jones-Code#1",
  count: 3,
  threshold: 3,
  since: "2026-12-11T08:00:00.000Z",
  lastAdvanceAt: null,
  basis: "observed",
  ...overrides,
});

describe("progress tripwire contract", () => {
  it("names the four tripwires, three levels and two bases", () => {
    expect(TripwireKind.literals).toEqual([
      "ci_review_streak",
      "redelegation",
      "stalled_advance",
      "message_cycle",
    ]);
    expect(TripwireLevel.literals).toEqual(["clear", "advised", "open"]);
    expect(TripwireBasis.literals).toEqual(["observed", "unknown"]);
  });

  it("opens at the threshold and advises one short of it", () => {
    expect([0, 1, 2, 3, 4].map((count) => tripwireLevelFor(count, 3))).toEqual([
      "clear",
      "clear",
      "advised",
      "open",
      "open",
    ]);
    expect([0, 1].map((count) => tripwireLevelFor(count, 1))).toEqual(["clear", "open"]);
    expect([0, 1, 2].map((count) => tripwireLevelFor(count, 2))).toEqual([
      "clear",
      "advised",
      "open",
    ]);
  });

  it("round-trips a coherent tripwire and rejects incoherent levels", () => {
    expect(decodeTripwire(tripwire())).toEqual(tripwire());
    expect(decodeTripwire(tripwire({ level: "clear", count: 9, basis: "unknown" }))).toMatchObject({
      level: "clear",
    });
    // INV-25 on the wire: an unknown basis is always clear.
    for (const level of ["advised", "open"] as const) {
      expect(() => decodeTripwire(tripwire({ level, basis: "unknown" }))).toThrow(
        "A tripwire without an observed basis is clear.",
      );
    }
    expect(() => decodeTripwire(tripwire({ level: "advised" }))).toThrow(
      "The level must follow from the count and threshold.",
    );
    expect(() => decodeTripwire(tripwire({ threshold: 0 }))).toThrow();
  });

  it("refuses or overrides only for an open tripwire, always naming the override", () => {
    expect(
      decodeDecision({
        outcome: "refused",
        tripwire: tripwire(),
        overridePath: "explicit_override",
      }),
    ).toMatchObject({ outcome: "refused" });
    expect(decodeDecision({ outcome: "admitted", tripwire: null })).toEqual({
      outcome: "admitted",
      tripwire: null,
    });
    expect(() =>
      decodeDecision({
        outcome: "refused",
        tripwire: tripwire({ level: "advised", count: 2 }),
        overridePath: "explicit_override",
      }),
    ).toThrow("Only an open tripwire with an observed basis refuses or needs an override.");
    expect(() => decodeDecision({ outcome: "refused", tripwire: tripwire() })).toThrow();
    expect(() =>
      decodeDecision({
        outcome: "admitted_by_override",
        tripwire: tripwire({ level: "clear", count: 0 }),
      }),
    ).toThrow();
  });

  it("raises Impact Frames only for open tripwires", () => {
    const openedAt = "2026-12-11T09:00:00.000Z";
    expect(decodeFrame({ tripwire: tripwire(), openedAt })).toEqual({
      tripwire: tripwire(),
      openedAt,
    });
    expect(() =>
      decodeFrame({ tripwire: tripwire({ level: "advised", count: 2 }), openedAt }),
    ).toThrow("An Impact Frame is raised only by an open tripwire.");
  });

  it("keys episodes by thread, kind and subject", () => {
    const keys = [
      tripwire(),
      tripwire({ threadId: ThreadId.make("thread-b") }),
      tripwire({ kind: "redelegation" }),
      tripwire({ subjectKey: "pr:other" }),
    ].map(tripwireEpisodeKey);
    expect(new Set(keys).size).toBe(keys.length);
    expect(tripwireEpisodeKey(tripwire({ count: 7, level: "open" }))).toBe(keys[0]);
  });

  it("treats exactly W18's calm waits as calm", () => {
    const calm = WaitPrimary.literals.filter((wait) =>
      isObligation({
        id: "obligation",
        kind: "pr_checks",
        label: "",
        since: null,
        wakeAt: null,
        actionability: "none",
        wait,
        recoveryCode: null,
      }),
    );
    expect(TripwireCalmWait.literals).toEqual(calm);
  });
});

describe("progress tripwire inputs (INV-27)", () => {
  // Every field an input may carry. Adding one is a deliberate change to this list.
  const ALLOWED_FIELDS = [
    "admissions",
    "admittedAt",
    "advances",
    "agentMessages",
    "at",
    "attempt",
    "awaited",
    "basis",
    "checkpointId",
    "delegations",
    "endedAt",
    "filesChanged",
    "headSha",
    "items",
    "kind",
    "linesAdded",
    "linesRemoved",
    "messageId",
    "now",
    "observedAt",
    "pauses",
    "primary",
    "pullRequestId",
    "pullRequests",
    "reason",
    "requiredState",
    "runId",
    "runs",
    "runtime",
    "scopeKey",
    "sent",
    "sentAt",
    "since",
    "sourceId",
    "startedAt",
    "taskId",
    "threadId",
    "threads",
    "toThreadId",
    "until",
    "waits",
  ];
  const TEXT_LIKE =
    /title|body|text|content|summary|label|prompt|description|name|note|patch|hunk/iu;

  const fieldsOf = (ast: SchemaAST.AST, into: Set<string>): Set<string> => {
    switch (ast._tag) {
      case "Objects":
        for (const property of ast.propertySignatures) {
          into.add(String(property.name));
          fieldsOf(property.type, into);
        }
        return into;
      case "Arrays":
        for (const element of [...ast.elements, ...ast.rest]) fieldsOf(element, into);
        return into;
      case "Union":
        for (const member of ast.types) fieldsOf(member, into);
        return into;
      default:
        return into;
    }
  };

  it("carry only IDs, counts, hashes, timestamps and states", () => {
    const fields = [
      ...fieldsOf(EvaluateTripwiresInput.ast, new Set()),
      ...fieldsOf(TripwireRepeatedEffect.ast, new Set()),
    ];
    expect([...new Set(fields)].toSorted()).toEqual(ALLOWED_FIELDS);
    expect(fields.filter((field) => TEXT_LIKE.test(field))).toEqual([]);
  });
});

describe("deriveScopeKey", () => {
  const project = ProjectId.make("project-1");

  it("matches the platform SHA-256 across block boundaries and Unicode", () => {
    const samples = [
      "",
      "abc",
      "a".repeat(55),
      "a".repeat(56),
      "a".repeat(63),
      "a".repeat(64),
      "a".repeat(65),
      "a".repeat(1000),
      "héllo wörld",
      "😀".repeat(40),
      "line one\nline two\u0000",
    ];
    // A fixed-seed walk over code points, including astral characters.
    let state = 20261211;
    for (let sample = 0; sample < 200; sample++) {
      let text = "";
      const length = sample % 150;
      for (let index = 0; index < length; index++) {
        state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
        const codePoint = state % 3 === 0 ? 0x1f300 + (state % 512) : 0x20 + (state % 0x2fe0);
        text += String.fromCodePoint(codePoint >= 0xd800 && codePoint <= 0xdfff ? 0x41 : codePoint);
      }
      samples.push(text);
    }
    for (const text of samples) {
      expect(tripwireSha256Hex(text)).toBe(
        NodeCrypto.createHash("sha256").update(text).digest("hex"),
      );
    }
  });

  it("hashes a canonical preimage of the normalized scope", () => {
    const key = deriveScopeKey(project, " refs/heads/feature/x/ ", " Builder ", {
      task: "  Fix   the\tBUILD  ",
    });
    const preimage = JSON.stringify([
      "t3.tripwire-scope/v1",
      "project-1",
      "feature/x",
      "builder",
      "task",
      "fix the build",
    ]);
    expect(key).toBe(NodeCrypto.createHash("sha256").update(preimage).digest("hex"));
    expect(isScopeKey(key)).toBe(true);
  });

  it("is stable for equivalent tasks and distinct for different scopes", () => {
    const base = deriveScopeKey(project, "main", "builder", { task: "Implement lane A1" });
    expect(deriveScopeKey(project, "main", "builder", { task: "implement   LANE a1\n" })).toBe(
      base,
    );
    expect(deriveScopeKey(project, "main/", "builder", { task: "Implement lane A1" })).toBe(base);
    const long = "x".repeat(SCOPE_KEY_TASK_PREFIX_LENGTH);
    expect(deriveScopeKey(project, "main", "builder", { task: `${long} first tail` })).toBe(
      deriveScopeKey(project, "main", "builder", { task: `${long} second tail` }),
    );
    const variants = [
      deriveScopeKey(ProjectId.make("project-2"), "main", "builder", { task: "Implement lane A1" }),
      deriveScopeKey(project, "release", "builder", { task: "Implement lane A1" }),
      deriveScopeKey(project, "main", "reviewer", { task: "Implement lane A1" }),
      deriveScopeKey(project, "main", "builder", { task: "Implement lane A2" }),
      deriveScopeKey(project, "main", "builder", { explicitScopeKey: "implement lane a1" }),
      deriveScopeKey(project, "/", "builder", { task: "Implement lane A1" }),
    ];
    expect(new Set([base, ...variants]).size).toBe(variants.length + 1);
  });

  it("keeps a task prefix of whole code points", () => {
    const prefix = normalizeScopeTaskPrefix(`${"a".repeat(SCOPE_KEY_TASK_PREFIX_LENGTH - 1)}😀😀`);
    expect(Array.from(prefix)).toHaveLength(SCOPE_KEY_TASK_PREFIX_LENGTH);
    expect(prefix.isWellFormed()).toBe(true);
    expect(normalizeScopeTaskPrefix("Ｆｕｌｌ width")).toBe("full width");
  });
});
