import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ObligationId,
  ObligationKind,
  RecoveryCode,
  THREAD_WAIT_LABEL_MAX_LENGTH,
  THREAD_WAIT_MAX_OBLIGATIONS,
  THREAD_WAIT_SUMMARY_MAX_LENGTH,
  ThreadWaitState,
  WaitPrimary,
  obligationKey,
  type WaitActionability,
} from "@t3tools/contracts/jones/threadWait";
import { describe, expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Schema from "effect/Schema";

import {
  OBLIGATION_KIND_DESCRIPTORS,
  RECOVERY_CODE_DESCRIPTORS,
  WAIT_PRIMARY_DESCRIPTORS,
} from "./obligationTaxonomy.ts";
import { projectThreadWait, type OpenObligation } from "./projectThreadWait.ts";

const decodeState = Schema.decodeUnknownSync(ThreadWaitState);
const encodeState = Schema.encodeSync(ThreadWaitState);
const overTheWire = (state: ThreadWaitState) =>
  decodeState(JSON.parse(JSON.stringify(encodeState(state))));

// The wait each kind argues for, restated here so a changed descriptor fails a test.
const WAIT_BY_KIND: Record<ObligationKind, WaitPrimary | null> = {
  delegated_task: "waiting_on_children",
  native_subagent: "waiting_on_children",
  workflow_agent: "waiting_on_children",
  peer_reply: "waiting_on_children",
  pr_checks: "waiting_on_ci",
  pr_merge: "waiting_on_ci",
  awaited_command: "waiting_on_ci",
  awaited_monitor: "waiting_on_ci",
  usage_limit_resume: "paused_rate_limit",
  owner_question: "needs_owner_input",
  owner_approval: "needs_owner_input",
  guard_hold: "needs_owner_input",
  secret_request: "needs_owner_input",
  plan_review: "needs_owner_input",
  merge_stop: "needs_owner_input",
  guest_message: "needs_owner_input",
  active_run: null,
  queued_run: null,
  wake_delivery: null,
  owed_result: null,
  launch_intent: null,
  goal: null,
  handoff_offer: null,
  terminal_process: null,
  writer_fence: null,
  scheduled_binding: null,
};
const WAIT_ORDER = [
  "needs_owner_input",
  "blocked_recovery_needed",
  "paused_rate_limit",
  "waiting_on_ci",
  "waiting_on_children",
] as const satisfies ReadonlyArray<WaitPrimary>;
const ACTIONABILITY: Record<WaitPrimary, WaitActionability> = {
  needs_owner_input: "owner",
  blocked_recovery_needed: "recovery",
  paused_rate_limit: "none",
  waiting_on_ci: "none",
  waiting_on_children: "none",
};
const ACTIONABILITY_RANK: Record<WaitActionability, number> = { none: 0, recovery: 1, owner: 2 };
const COUNT_KEYS = {
  needs_owner_input: "needsOwnerInput",
  blocked_recovery_needed: "blockedRecoveryNeeded",
  paused_rate_limit: "pausedRateLimit",
  waiting_on_ci: "waitingOnCi",
  waiting_on_children: "waitingOnChildren",
} as const;
const noCounts = () => ({
  total: 0,
  needsOwnerInput: 0,
  blockedRecoveryNeeded: 0,
  pausedRateLimit: 0,
  waitingOnCi: 0,
  waitingOnChildren: 0,
  plumbing: 0,
});
// Present, at most 120 characters, and without stray whitespace at either end.
const COPY = /^\S(?:.{0,118}\S)?$/u;

type Details = Omit<OpenObligation, "id" | "kind">;
const open = (kind: ObligationKind, id: string, details: Details = {}): OpenObligation => ({
  id: ObligationId.make(id),
  kind,
  ...details,
});
const project = (...obligations: ReadonlyArray<OpenObligation>) =>
  projectThreadWait({ obligations });
const twoDigits = (value: number) => String(value).padStart(2, "0");
const at = (hour: number, minute = 0) =>
  `2026-12-11T${twoDigits(hour)}:${twoDigits(minute)}:00.000Z`;
const children = (count: number) =>
  Array.from({ length: count }, (_, index) =>
    open("delegated_task", `child-${String(index).padStart(2, "0")}`),
  );

describe("obligation taxonomy", () => {
  it("gives every kind a distinct precedence and bounded copy", () => {
    const descriptors = ObligationKind.literals.map((kind) => OBLIGATION_KIND_DESCRIPTORS[kind]);
    expect(Object.keys(OBLIGATION_KIND_DESCRIPTORS).toSorted()).toEqual(
      ObligationKind.literals.toSorted(),
    );
    expect(new Set(descriptors.map(({ precedence }) => precedence)).size).toBe(descriptors.length);
    for (const descriptor of descriptors) {
      expect(descriptor.label).toMatch(COPY);
      if (descriptor.class === "owner_input") expect(descriptor.ownerAction).toMatch(COPY);
    }
  });

  it("gives every recovery code a distinct precedence, label and remedy", () => {
    const descriptors = RecoveryCode.literals.map((code) => RECOVERY_CODE_DESCRIPTORS[code]);
    expect(Object.keys(RECOVERY_CODE_DESCRIPTORS).toSorted()).toEqual(
      RecoveryCode.literals.toSorted(),
    );
    for (const field of ["precedence", "label", "remedy"] as const) {
      const values = descriptors.map((descriptor) => descriptor[field]);
      expect(new Set(values).size).toBe(descriptors.length);
    }
    for (const { label, remedy } of descriptors) {
      expect(label).toMatch(COPY);
      expect(remedy).toMatch(COPY);
    }
  });

  it("ranks owner input, then recovery, ahead of every calm wait", () => {
    const ranked = WaitPrimary.literals.toSorted(
      (left, right) =>
        WAIT_PRIMARY_DESCRIPTORS[left].precedence - WAIT_PRIMARY_DESCRIPTORS[right].precedence,
    );
    expect(ranked).toEqual(WAIT_ORDER);
    for (const wait of WaitPrimary.literals) {
      expect(WAIT_PRIMARY_DESCRIPTORS[wait].actionability).toBe(ACTIONABILITY[wait]);
      expect(WAIT_PRIMARY_DESCRIPTORS[wait].label).toMatch(COPY);
    }
  });
});

describe("projectThreadWait", () => {
  it("reports no wait when nothing is open", () => {
    expect(projectThreadWait({ obligations: [] })).toEqual({
      schemaVersion: "t3.thread-wait/v1",
      primary: null,
      actionability: "none",
      since: null,
      summary: "Not waiting",
      counts: noCounts(),
      obligations: [],
      truncated: false,
      nextWake: null,
      action: null,
      coverage: { complete: true, unobservedKinds: [] },
    });
  });

  it("projects a mixed thread into one complete state", () => {
    const state = projectThreadWait({
      obligations: [
        open("writer_fence", "fence-1"),
        open("delegated_task", "task-7", {
          label: "Review the parser",
          since: at(9),
          threadId: ThreadId.make("thread-child"),
          environmentId: EnvironmentId.make("environment-b"),
        }),
        open("pr_checks", "pr-41", { label: "Checks on #41", since: at(10), wakeAt: at(16) }),
        open("owner_approval", "request-3", { label: "Approve the schema change", since: at(11) }),
      ],
      unobservedKinds: ["terminal_process"],
    });
    expect(state).toEqual({
      schemaVersion: "t3.thread-wait/v1",
      primary: "needs_owner_input",
      actionability: "owner",
      since: at(11),
      summary: "Needs owner input: Approve the schema change",
      counts: {
        ...noCounts(),
        total: 4,
        needsOwnerInput: 1,
        waitingOnCi: 1,
        waitingOnChildren: 1,
        plumbing: 1,
      },
      obligations: [
        {
          id: "request-3",
          kind: "owner_approval",
          label: "Approve the schema change",
          since: at(11),
          wakeAt: null,
          actionability: "owner",
          wait: "needs_owner_input",
          recoveryCode: null,
        },
        {
          id: "pr-41",
          kind: "pr_checks",
          label: "Checks on #41",
          since: at(10),
          wakeAt: at(16),
          actionability: "none",
          wait: "waiting_on_ci",
          recoveryCode: null,
        },
        {
          id: "task-7",
          kind: "delegated_task",
          label: "Review the parser",
          since: at(9),
          wakeAt: null,
          threadId: "thread-child",
          environmentId: "environment-b",
          actionability: "none",
          wait: "waiting_on_children",
          recoveryCode: null,
        },
        {
          id: "fence-1",
          kind: "writer_fence",
          label: "Writer fence",
          since: null,
          wakeAt: null,
          actionability: "none",
          wait: null,
          recoveryCode: null,
        },
      ],
      truncated: false,
      nextWake: { at: at(16), obligationId: "pr-41", obligationKind: "pr_checks" },
      action: {
        obligationId: "request-3",
        obligationKind: "owner_approval",
        label: "Approve or deny the request",
        actionability: "owner",
      },
      coverage: { complete: false, unobservedKinds: ["terminal_process"] },
    });
    expect(overTheWire(state)).toEqual(state);
  });

  it.each(ObligationKind.literals)("projects %s to the wait its class argues for", (kind) => {
    const wait = WAIT_BY_KIND[kind];
    const state = project(open(kind, "only", { since: at(9), wakeAt: at(17) }));
    expect(state.obligations).toEqual([
      {
        id: "only",
        kind,
        label: OBLIGATION_KIND_DESCRIPTORS[kind].label,
        since: at(9),
        wakeAt: at(17),
        actionability: wait === "needs_owner_input" ? "owner" : "none",
        wait,
        recoveryCode: null,
      },
    ]);
    expect(state.primary).toBe(wait);
    expect(state.actionability).toBe(wait === null ? "none" : ACTIONABILITY[wait]);
    expect(state.counts).toEqual({
      ...noCounts(),
      total: 1,
      [wait === null ? "plumbing" : COUNT_KEYS[wait]]: 1,
    });
    expect(state.action === null).toBe(wait !== "needs_owner_input");
    expect(overTheWire(state)).toEqual(state);
  });

  it.each(RecoveryCode.literals)("turns %s into a named recovery step", (code) => {
    const { label, remedy } = RECOVERY_CODE_DESCRIPTORS[code];
    const state = project(
      open("pr_checks", "checks"),
      open("delegated_task", "child", { recoveryCode: code }),
    );
    expect(state).toMatchObject({
      primary: "blocked_recovery_needed",
      actionability: "recovery",
      summary: `Recovery needed (${code}): ${label}`,
      action: {
        obligationId: "child",
        obligationKind: "delegated_task",
        label: remedy,
        actionability: "recovery",
        recoveryCode: code,
      },
    });
    expect(state.obligations[0]).toMatchObject({
      id: "child",
      actionability: "recovery",
      wait: "blocked_recovery_needed",
      recoveryCode: code,
    });
    expect(overTheWire(state)).toEqual(state);
  });

  it.each(ObligationKind.literals)("lets any recovery code hold %s", (kind) => {
    for (const code of RecoveryCode.literals) {
      const state = project(open(kind, "held", { wakeAt: at(17), recoveryCode: code }));
      expect(state.primary).toBe("blocked_recovery_needed");
      expect(state.action).toMatchObject({ obligationKind: kind, recoveryCode: code });
      expect(state.counts).toEqual({ ...noCounts(), total: 1, blockedRecoveryNeeded: 1 });
    }
  });

  const goal = open("goal", "goal");
  const child = open("native_subagent", "child");
  const prChecks = open("pr_checks", "checks");
  const pause = open("usage_limit_resume", "limit", { wakeAt: at(17) });
  const stale = open("delegated_task", "stale-child", { recoveryCode: "RC-01" });
  const question = open("owner_question", "question");

  it.each([
    ["owner input", "needs_owner_input", [goal, child, prChecks, pause, stale, question]],
    ["recovery", "blocked_recovery_needed", [goal, child, prChecks, pause, stale]],
    ["an armed pause", "paused_rate_limit", [goal, child, prChecks, pause]],
    ["CI", "waiting_on_ci", [goal, child, prChecks]],
    ["children", "waiting_on_children", [goal, child]],
  ] as const)("puts %s ahead of every wait ranked after it", (_name, primary, obligations) => {
    const state = projectThreadWait({ obligations });
    expect(state.primary).toBe(primary);
    expect(state.actionability).toBe(ACTIONABILITY[primary]);
    expect(state.obligations[0]?.wait).toBe(primary);
    expect(state.counts.total).toBe(obligations.length);
  });

  it("reports no wait for plumbing alone", () => {
    const state = project(goal, open("queued_run", "queued"), open("writer_fence", "fence"));
    expect(state).toMatchObject({
      primary: null,
      actionability: "none",
      since: null,
      summary: "Not waiting",
      action: null,
    });
    expect(state.counts).toEqual({ ...noCounts(), total: 3, plumbing: 3 });
  });

  it("calls a usage-limit pause calm while a resume time is armed", () => {
    const state = project(
      open("usage_limit_resume", "limit", { since: at(12), wakeAt: "2026-12-11T19:00:00+02:00" }),
    );
    expect(state).toMatchObject({
      primary: "paused_rate_limit",
      actionability: "none",
      since: at(12),
      summary: `Paused for a usage limit until ${at(17)}`,
      nextWake: { at: at(17), obligationId: "limit", obligationKind: "usage_limit_resume" },
      action: null,
    });
    expect(state.counts).toEqual({ ...noCounts(), total: 1, pausedRateLimit: 1 });
  });

  const unarmed: ReadonlyArray<readonly [string, Details]> = [
    ["no resume time", {}],
    ["a null resume time", { wakeAt: null }],
    ["an empty resume time", { wakeAt: "" }],
    ["an unreadable resume time", { wakeAt: "in five hours" }],
    ["a resume time without a zone", { wakeAt: "2026-12-11T17:00:00" }],
    ["a resume date without a time", { wakeAt: "2026-12-11" }],
    ["an impossible resume date", { wakeAt: "2026-02-30T17:00:00Z" }],
  ];
  it.each(unarmed)("needs recovery RC-07 for a usage-limit pause with %s", (_name, details) => {
    const state = project(
      open("pr_checks", "checks"),
      open("usage_limit_resume", "limit", details),
    );
    expect(state).toMatchObject({
      primary: "blocked_recovery_needed",
      actionability: "recovery",
      summary: "Recovery needed (RC-07): Unarmed rate-limit pause",
      nextWake: null,
      action: {
        obligationId: "limit",
        obligationKind: "usage_limit_resume",
        label: "Arm a resume time or resume the thread by hand",
        actionability: "recovery",
        recoveryCode: "RC-07",
      },
    });
    expect(state.obligations[0]).toMatchObject({
      id: "limit",
      actionability: "recovery",
      wait: "blocked_recovery_needed",
      recoveryCode: "RC-07",
      wakeAt: null,
    });
    expect(state.counts).toEqual({
      ...noCounts(),
      total: 2,
      blockedRecoveryNeeded: 1,
      waitingOnCi: 1,
    });
  });

  it("names the missing resume whatever else the pause's source reported", () => {
    const missing = project(open("usage_limit_resume", "limit", { recoveryCode: "RC-06" }));
    expect(missing.action).toMatchObject({ recoveryCode: "RC-07" });
    const armed = project(
      open("usage_limit_resume", "limit", { wakeAt: at(17), recoveryCode: "RC-03" }),
    );
    expect(armed.primary).toBe("blocked_recovery_needed");
    expect(armed.action).toMatchObject({ recoveryCode: "RC-03" });
    expect(armed.counts.pausedRateLimit).toBe(0);
  });

  it("keeps an unarmed pause a recovery need behind owner input and during a run", () => {
    const limit = open("usage_limit_resume", "limit");
    const behindOwner = project(limit, open("owner_approval", "approval"));
    expect(behindOwner.primary).toBe("needs_owner_input");
    expect(
      behindOwner.obligations.map(({ id, wait, recoveryCode }) => [id, wait, recoveryCode]),
    ).toEqual([
      ["approval", "needs_owner_input", null],
      ["limit", "blocked_recovery_needed", "RC-07"],
    ]);
    const running = project(limit, open("active_run", "run"));
    expect(running.primary).toBe("blocked_recovery_needed");
    expect(running.action).toMatchObject({ recoveryCode: "RC-07" });
  });

  it("does not call a running thread waiting on calm work", () => {
    const state = project(
      open("active_run", "run", { since: at(13) }),
      open("delegated_task", "child", { since: at(9) }),
      open("pr_checks", "checks"),
      open("usage_limit_resume", "limit", { wakeAt: at(17) }),
    );
    expect(state).toMatchObject({
      primary: null,
      actionability: "none",
      since: null,
      summary: "Running",
      action: null,
      nextWake: { at: at(17), obligationId: "limit" },
    });
    expect(state.counts).toEqual({
      ...noCounts(),
      total: 4,
      pausedRateLimit: 1,
      waitingOnCi: 1,
      waitingOnChildren: 1,
      plumbing: 1,
    });
    expect(state.obligations.map(({ id }) => id)).toEqual(["limit", "checks", "child", "run"]);
    expect(overTheWire(state)).toEqual(state);
  });

  it("stops a running thread for the owner or for recovery", () => {
    const run = open("active_run", "run");
    expect(project(run, open("guard_hold", "hold")).primary).toBe("needs_owner_input");
    expect(project(run, open("peer_reply", "reply", { recoveryCode: "RC-10" })).primary).toBe(
      "blocked_recovery_needed",
    );
    const orphaned = project(
      open("active_run", "run", { recoveryCode: "RC-06" }),
      open("delegated_task", "child"),
    );
    expect(orphaned.summary).toBe("Recovery needed (RC-06): Orphaned run");
  });

  it.each([
    [19, 19, false],
    [20, 20, false],
    [21, 20, true],
    [45, 20, true],
  ])("lists %i open obligations as %i, truncated %s", (total, listed, truncated) => {
    const state = projectThreadWait({ obligations: children(total) });
    expect(state.obligations).toHaveLength(listed);
    expect(state.truncated).toBe(truncated);
    expect(state.counts).toEqual({ ...noCounts(), total, waitingOnChildren: total });
    expect(state.summary).toBe(`Waiting on children: Delegated task (+${total - 1} more)`);
    expect(overTheWire(state)).toEqual(state);
  });

  it("keeps what is beyond the list in the counts, the action and the next wake", () => {
    const state = projectThreadWait({
      obligations: [
        ...children(30),
        open("goal", "goal", { wakeAt: at(15) }),
        open("owner_question", "question", { label: "Which base branch?" }),
      ],
    });
    expect(state.obligations).toHaveLength(THREAD_WAIT_MAX_OBLIGATIONS);
    expect(state.obligations[0]).toMatchObject({ id: "question" });
    expect(state.obligations.map(({ id }) => id)).not.toContain("goal");
    expect(state.truncated).toBe(true);
    expect(state.counts).toEqual({
      ...noCounts(),
      total: 32,
      needsOwnerInput: 1,
      waitingOnChildren: 30,
      plumbing: 1,
    });
    expect(state.nextWake).toEqual({ at: at(15), obligationId: "goal", obligationKind: "goal" });
    expect(state.action).toMatchObject({ obligationId: "question", label: "Answer the question" });
    expect(overTheWire(state)).toEqual(state);
  });

  it("lists the most actionable first, then the oldest, then by id", () => {
    const state = project(
      open("goal", "goal"),
      open("delegated_task", "child-b", { since: at(9) }),
      open("delegated_task", "child-a", { since: at(9) }),
      open("delegated_task", "child-unknown"),
      open("delegated_task", "child-old", { since: at(8) }),
      open("pr_merge", "merge"),
      open("pr_checks", "checks"),
      open("usage_limit_resume", "limit", { wakeAt: at(17) }),
      open("peer_reply", "stale", { recoveryCode: "RC-01" }),
      open("wake_delivery", "lost", { recoveryCode: "RC-03" }),
      open("owner_question", "question"),
      open("guard_hold", "hold"),
    );
    expect(state.obligations.map(({ id }) => id)).toEqual([
      "hold",
      "question",
      "lost",
      "stale",
      "limit",
      "checks",
      "merge",
      "child-old",
      "child-a",
      "child-b",
      "child-unknown",
      "goal",
    ]);
  });

  it("counts a repeated obligation once, as the report that needs recovery", () => {
    const state = project(
      open("delegated_task", "child", { label: "First report", since: at(10) }),
      open("delegated_task", "child", {
        label: "Second report",
        since: at(9),
        recoveryCode: "RC-02",
      }),
      open("delegated_task", "child", { label: "Third report", since: at(8) }),
      open("native_subagent", "child"),
      open("owner_question", "question", { label: "Pending" }),
      open("owner_question", "question", { label: "Undelivered", recoveryCode: "RC-04" }),
      open("pr_checks", "checks", { label: "Later report", since: at(10) }),
      open("pr_checks", "checks", { label: "Earlier report", since: at(9) }),
    );
    expect(state.counts).toEqual({
      ...noCounts(),
      total: 4,
      blockedRecoveryNeeded: 2,
      waitingOnCi: 1,
      waitingOnChildren: 1,
    });
    expect(
      state.obligations.map(({ kind, label, recoveryCode }) => [kind, label, recoveryCode]),
    ).toEqual([
      ["owner_question", "Undelivered", "RC-04"],
      ["delegated_task", "Second report", "RC-02"],
      ["pr_checks", "Earlier report", null],
      ["native_subagent", "Native subagent", null],
    ]);
  });

  it("falls back to the kind's label and keeps a reported label on one bounded line", () => {
    const state = project(
      open("pr_checks", "blank", { label: " \n\t " }),
      open("pr_checks", "lines", { label: "  build\r\n\tand   test\u0007 " }),
      open("pr_checks", "long", { label: "x".repeat(THREAD_WAIT_LABEL_MAX_LENGTH + 30) }),
      open("pr_checks", "pair", { label: `${"x".repeat(THREAD_WAIT_LABEL_MAX_LENGTH - 2)}😀xx` }),
    );
    expect(Object.fromEntries(state.obligations.map(({ id, label }) => [id, label]))).toEqual({
      blank: "Pull request checks",
      lines: "build and test",
      long: `${"x".repeat(119)}…`,
      pair: `${"x".repeat(118)}…`,
    });
  });

  it("keeps a long summary within bounds and still counts the rest", () => {
    const state = project(
      open("owner_question", "a", { label: "q".repeat(120), since: at(8) }),
      open("owner_question", "b", { since: at(9) }),
      open("owner_question", "c", { since: at(10) }),
    );
    expect(state.summary).toHaveLength(THREAD_WAIT_SUMMARY_MAX_LENGTH);
    expect(state.summary).toBe(`Needs owner input: ${"q".repeat(90)}… (+2 more)`);
  });

  it("reads only zoned instants and reports them in UTC", () => {
    const state = project(
      open("delegated_task", "older", { since: at(8) }),
      open("pr_checks", "zoneless", { since: "2026-12-11T09:00:00", wakeAt: "tomorrow" }),
      open("pr_checks", "offset", {
        since: "2026-12-11T11:30:00+02:00",
        wakeAt: "2026-12-11T10:00:00.5-05:00",
      }),
    );
    expect(state.obligations.map(({ id, since, wakeAt }) => [id, since, wakeAt])).toEqual([
      ["offset", at(9, 30), "2026-12-11T15:00:00.500Z"],
      ["zoneless", null, null],
      ["older", at(8), null],
    ]);
    expect(state.primary).toBe("waiting_on_ci");
    expect(state.since).toBe(at(9, 30));
    expect(state.nextWake).toEqual({
      at: "2026-12-11T15:00:00.500Z",
      obligationId: "offset",
      obligationKind: "pr_checks",
    });
  });

  it("names the most actionable obligation for a shared next wake", () => {
    const state = project(
      open("goal", "goal", { wakeAt: at(16) }),
      open("pr_checks", "checks", { wakeAt: at(15) }),
      open("usage_limit_resume", "limit", { wakeAt: "2026-12-11T17:00:00+02:00" }),
    );
    expect(state.nextWake).toEqual({
      at: at(15),
      obligationId: "limit",
      obligationKind: "usage_limit_resume",
    });
  });

  it("says which kinds went unobserved, once each, in contract order", () => {
    const unobserved = ["goal", "pr_checks", "goal", "delegated_task"] as const;
    const nothingSeen = projectThreadWait({ obligations: [], unobservedKinds: unobserved });
    expect(nothingSeen.coverage).toEqual({
      complete: false,
      unobservedKinds: ["delegated_task", "pr_checks", "goal"],
    });
    expect(nothingSeen.primary).toBeNull();
    expect(nothingSeen.summary).toBe("No wait observed, but coverage is incomplete");
    const waiting = projectThreadWait({ obligations: [child], unobservedKinds: unobserved });
    expect(waiting.primary).toBe("waiting_on_children");
    expect(waiting.summary).toBe("Waiting on children: Native subagent");
    expect(waiting.coverage.complete).toBe(false);
    expect(overTheWire(waiting)).toEqual(waiting);
  });
});

// Fixed runs and seed keep these properties deterministic and fast in PR CI.
const checks = { arbitrary: { runs: 300, seed: 20261211 } } as const;

const integer = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })));
const pick = <A>(table: ReadonlyArray<A>) =>
  Arbitrary.map(integer(0, table.length - 1), (index) => table[index]!);
const oneOf = <A>(...choices: ReadonlyArray<Arbitrary.Arbitrary<A>>) =>
  Arbitrary.flatMap(integer(0, choices.length - 1), (index) => choices[index]!);
// Optional properties are omitted rather than set to undefined.
const present = <K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> =>
  value === undefined ? {} : ({ [key]: value } as Record<K, V>);

// Each readable time with the UTC instant it names, worked out by hand so this oracle does not
// share the projection's parser. Instants in this form sort as text.
const INSTANTS = new Map<string, string>([
  ["2026-12-11T08:00:00Z", "2026-12-11T08:00:00.000Z"],
  ["2026-12-11T08:00:00.000Z", "2026-12-11T08:00:00.000Z"],
  ["2026-12-11T10:00:00+02:00", "2026-12-11T08:00:00.000Z"],
  ["2026-12-11T09:30:00.250Z", "2026-12-11T09:30:00.250Z"],
  ["2026-12-10T23:59:59-08:00", "2026-12-11T07:59:59.000Z"],
  ["2026-12-12T00:00:00Z", "2026-12-12T00:00:00.000Z"],
  ["2027-01-01T00:00:00+00:00", "2027-01-01T00:00:00.000Z"],
]);
const UNREADABLE_TIMES = [
  undefined,
  null,
  "",
  "soon",
  "2026-12-11T08:00:00",
  "2026-12-11",
  "2026-02-30T08:00:00Z",
  "1796983200000",
];
const instantOf = (value: string | null | undefined) =>
  typeof value === "string" ? (INSTANTS.get(value) ?? null) : null;
const earliest = (instants: ReadonlyArray<string | null>) =>
  instants.filter((instant): instant is string => instant !== null).toSorted()[0] ?? null;

// The wait one report argues for, restated without the projection's own code.
const waitOf = (obligation: OpenObligation): WaitPrimary | null =>
  (obligation.recoveryCode ?? null) !== null ||
  (obligation.kind === "usage_limit_resume" && instantOf(obligation.wakeAt) === null)
    ? "blocked_recovery_needed"
    : WAIT_BY_KIND[obligation.kind];

// Repeats of one kind and id count once. They differ only in whether they need recovery, and
// the report that does is the one that stands.
const distinctWaits = (obligations: ReadonlyArray<OpenObligation>) => {
  const waits = new Map<
    string,
    { readonly kind: ObligationKind; readonly wait: WaitPrimary | null }
  >();
  for (const obligation of obligations) {
    const key = obligationKey(obligation);
    const wait = waitOf(obligation);
    if (!waits.has(key) || wait === "blocked_recovery_needed") {
      waits.set(key, { kind: obligation.kind, wait });
    }
  }
  return [...waits.values()];
};
const expectedCounts = (waits: ReturnType<typeof distinctWaits>) => {
  const counts = { ...noCounts(), total: waits.length };
  for (const { wait } of waits) counts[wait === null ? "plumbing" : COUNT_KEYS[wait]] += 1;
  return counts;
};
const expectedPrimary = (waits: ReturnType<typeof distinctWaits>) => {
  const running = waits.some(({ kind, wait }) => kind === "active_run" && wait === null);
  return (
    WAIT_ORDER.find(
      (candidate) =>
        waits.some(({ wait }) => wait === candidate) &&
        (ACTIONABILITY[candidate] !== "none" || !running),
    ) ?? null
  );
};

function shuffle<A>(values: ReadonlyArray<A>, seed: number): Array<A> {
  const result = [...values];
  let state = seed >>> 0 || 1;
  for (let index = result.length - 1; index > 0; index--) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    const other = state % (index + 1);
    [result[index], result[other]] = [result[other]!, result[index]!];
  }
  return result;
}

const time = pick<string | null | undefined>([...INSTANTS.keys(), ...UNREADABLE_TIMES]);
const labelText = oneOf<string | undefined>(
  pick([
    undefined,
    "",
    "  ",
    "Build and test",
    "line one\nline two",
    "x".repeat(400),
    "😀".repeat(80),
  ]),
  Arbitrary.schema(Schema.String),
);
const noCode = pick<RecoveryCode | null | undefined>([undefined, null]);
const anyCode = oneOf<RecoveryCode | null | undefined>(
  noCode,
  noCode,
  noCode,
  pick(RecoveryCode.literals),
);
// A small pool makes repeats of one kind and id common.
const pooledId = pick(["a", "b", "c", "d", "e", "f"].map((id) => ObligationId.make(id)));
const threadId = pick([undefined, ThreadId.make("thread-a"), ThreadId.make("thread-b")]);
const environmentId = pick([undefined, EnvironmentId.make("environment-a")]);

const obligationOf = (
  kinds: ReadonlyArray<ObligationKind>,
  recoveryCode: Arbitrary.Arbitrary<RecoveryCode | null | undefined>,
  wakeAt: Arbitrary.Arbitrary<string | null | undefined> = time,
) =>
  Arbitrary.map(
    Arbitrary.all({
      kind: pick(kinds),
      id: pooledId,
      label: labelText,
      since: time,
      wakeAt,
      recoveryCode,
      threadId,
      environmentId,
    }),
    ({ kind, id, ...details }): OpenObligation => ({
      kind,
      id,
      ...present("label", details.label),
      ...present("since", details.since),
      ...present("wakeAt", details.wakeAt),
      ...present("recoveryCode", details.recoveryCode),
      ...present("threadId", details.threadId),
      ...present("environmentId", details.environmentId),
    }),
  );

const kindsArguingFor = (...waits: ReadonlyArray<WaitPrimary | null>) =>
  ObligationKind.literals.filter((kind) => waits.includes(WAIT_BY_KIND[kind]));
const calmKinds = kindsArguingFor("paused_rate_limit", "waiting_on_ci", "waiting_on_children");
const anyObligation = obligationOf(ObligationKind.literals, anyCode);
// Sets with and without anyone to act for, with and without a run, on both sides of the cap.
const obligations = Arbitrary.flatMap(
  Arbitrary.all({
    item: pick([
      anyObligation,
      obligationOf(ObligationKind.literals, noCode),
      obligationOf(calmKinds, noCode),
      obligationOf([...calmKinds, "active_run"], noCode),
      obligationOf(kindsArguingFor(null), noCode),
    ]),
    length: pick([0, 1, 2, 3, 5, 8, 19, 20, 21, 22, 30, 45]),
  }),
  ({ item, length }) => Arbitrary.array(item, { minLength: length, maxLength: length }),
);
const unobservedKinds = Arbitrary.array(pick(ObligationKind.literals), { maxLength: 6 });
const seed = integer(0, 1_000_000);
const distinct = (repeated: ReadonlyArray<OpenObligation>) =>
  repeated.map((obligation, index) => ({
    ...obligation,
    id: ObligationId.make(`${obligation.id}-${index}`),
  }));

// Its id is outside the pool, so no armed repeat can stand in for it.
const unarmedPause = Arbitrary.map(
  obligationOf(["usage_limit_resume"], anyCode, pick(UNREADABLE_TIMES)),
  (pause): OpenObligation => ({ ...pause, id: ObligationId.make("unarmed-pause") }),
);
const actionable = oneOf(
  obligationOf(kindsArguingFor("needs_owner_input"), noCode),
  obligationOf(ObligationKind.literals, pick(RecoveryCode.literals)),
  unarmedPause,
);

describe("projectThreadWait properties", () => {
  it.prop(
    "lists at most the cap, flags truncation exactly and counts every open obligation once",
    { obligations },
    ({ obligations }) => {
      const state = projectThreadWait({ obligations });
      const waits = distinctWaits(obligations);
      expect(state.obligations.length).toBeLessThanOrEqual(THREAD_WAIT_MAX_OBLIGATIONS);
      expect(state.obligations).toHaveLength(Math.min(waits.length, THREAD_WAIT_MAX_OBLIGATIONS));
      expect(state.truncated).toBe(waits.length > THREAD_WAIT_MAX_OBLIGATIONS);
      const { total, ...perWait } = state.counts;
      expect(total).toBe(waits.length);
      expect(Object.values(perWait).reduce((sum, count) => sum + count, 0)).toBe(total);
      expect(state.counts).toEqual(expectedCounts(waits));
      expect(new Set(state.obligations.map(obligationKey)).size).toBe(state.obligations.length);
    },
    checks,
  );

  it.prop(
    "keeps the summary and every label within bounds and always satisfies the contract",
    { obligations, unobservedKinds },
    ({ obligations, unobservedKinds }) => {
      const state = projectThreadWait({ obligations, unobservedKinds });
      expect(state.summary).not.toBe("");
      expect(state.summary.length).toBeLessThanOrEqual(THREAD_WAIT_SUMMARY_MAX_LENGTH);
      for (const { label } of state.obligations) {
        expect(label).not.toBe("");
        expect(label.length).toBeLessThanOrEqual(THREAD_WAIT_LABEL_MAX_LENGTH);
      }
      // Shortening must not cut a character in half.
      if (obligations.every(({ label }) => (label ?? "").isWellFormed())) {
        const texts = [state.summary, ...state.obligations.map(({ label }) => label)];
        expect(texts.filter((text) => !text.isWellFormed())).toEqual([]);
      }
      expect(overTheWire(state)).toStrictEqual(state);
    },
    checks,
  );

  it.prop(
    "derives the primary wait, its action and the list order from precedence alone",
    { obligations },
    ({ obligations }) => {
      const state = projectThreadWait({ obligations });
      const primary = expectedPrimary(distinctWaits(obligations));
      expect(state.primary).toBe(primary);
      expect(state.actionability).toBe(primary === null ? "none" : ACTIONABILITY[primary]);
      const ranks = state.obligations.map(({ wait }) =>
        wait === null ? WAIT_ORDER.length : WAIT_ORDER.indexOf(wait),
      );
      expect(ranks).toEqual(ranks.toSorted((left, right) => left - right));
      const first = state.obligations[0];
      if (primary !== null) expect(first?.wait).toBe(primary);
      expect(state.action === null).toBe(state.actionability === "none");
      if (state.action !== null) {
        expect(state.action).toMatchObject({
          obligationId: first?.id,
          obligationKind: first?.kind,
          actionability: state.actionability,
        });
      }
    },
    checks,
  );

  it.prop(
    "never calls a usage-limit pause without an armed resume a calm wait",
    { obligations, pause: unarmedPause, seed },
    ({ obligations, pause, seed }) => {
      const all = shuffle([...obligations, pause], seed);
      const state = projectThreadWait({ obligations: all });
      const waits = distinctWaits(all);
      const ownerLeads = waits.some(({ wait }) => wait === "needs_owner_input");
      expect(state.primary).toBe(ownerLeads ? "needs_owner_input" : "blocked_recovery_needed");
      expect(state.counts.pausedRateLimit).toBe(
        waits.filter(({ wait }) => wait === "paused_rate_limit").length,
      );
      const listed = state.obligations.find(({ id }) => id === pause.id);
      if (listed !== undefined) {
        expect(listed).toMatchObject({
          actionability: "recovery",
          wait: "blocked_recovery_needed",
          recoveryCode: "RC-07",
          wakeAt: null,
        });
      }
      // Only a recovery need that ranks ahead of the missing resume may lead it.
      if (state.action?.actionability === "recovery") {
        expect(RECOVERY_CODE_DESCRIPTORS[state.action.recoveryCode].precedence).toBeLessThanOrEqual(
          RECOVERY_CODE_DESCRIPTORS["RC-07"].precedence,
        );
      }
    },
    checks,
  );

  it.prop(
    "does not depend on the order of its input",
    { obligations, unobservedKinds, seed },
    ({ obligations, unobservedKinds, seed }) => {
      expect(
        projectThreadWait({
          obligations: shuffle(obligations, seed),
          unobservedKinds: shuffle(unobservedKinds, seed + 1),
        }),
      ).toStrictEqual(projectThreadWait({ obligations, unobservedKinds }));
    },
    checks,
  );

  it.prop(
    "never loses actionability when another obligation opens",
    { obligations, added: anyObligation },
    ({ obligations, added }) => {
      const before = projectThreadWait({ obligations });
      const after = projectThreadWait({ obligations: [...obligations, added] });
      expect(ACTIONABILITY_RANK[after.actionability]).toBeGreaterThanOrEqual(
        ACTIONABILITY_RANK[before.actionability],
      );
    },
    checks,
  );

  it.prop(
    "always has someone to act once an owner or recovery obligation opens",
    { obligations, added: actionable, seed },
    ({ obligations, added, seed }) => {
      const state = projectThreadWait({ obligations: shuffle([...obligations, added], seed) });
      expect(state.actionability).not.toBe("none");
      expect(state.action).not.toBeNull();
      const repeat = obligations.some(
        (obligation) => obligationKey(obligation) === obligationKey(added),
      );
      if (waitOf(added) === "needs_owner_input" && !repeat) {
        expect(state.actionability).toBe("owner");
      }
    },
    checks,
  );

  it.prop(
    "dates the wait from its oldest obligation and wakes at the earliest armed time",
    { obligations },
    ({ obligations }) => {
      const all = distinct(obligations);
      const state = projectThreadWait({ obligations: all });
      const behind =
        state.primary === null
          ? []
          : all.filter((obligation) => waitOf(obligation) === state.primary);
      expect(state.since).toBe(earliest(behind.map(({ since }) => instantOf(since))));
      expect(state.nextWake?.at ?? null).toBe(earliest(all.map(({ wakeAt }) => instantOf(wakeAt))));
    },
    checks,
  );
});
