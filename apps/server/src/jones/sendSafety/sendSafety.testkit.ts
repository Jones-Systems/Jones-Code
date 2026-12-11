import {
  DEFAULT_DICTATED_GRACE_MS,
  DEFAULT_TYPED_GRACE_MS,
  MIN_GRACE_MS,
  initialGraceWindow,
  isValidGraceMs,
  stepGraceWindow,
  type GraceConfig,
  type GraceEvent,
  type GraceStep,
  type GraceWindowState,
} from "./sendGraceWindow.ts";
import {
  classifyWrongMessageCorrection,
  evaluateSendSafety,
  type SendDraft,
  type WrongMessageCorrection,
} from "./sendSafetyGuard.ts";

export const THREAD = "thread-a";
export const OTHER_THREAD = "thread-b";
export const T0 = 1_000_000;

export const draftOf = (overrides: Partial<SendDraft> = {}): SendDraft => ({
  text: "Please run the focused server tests.",
  origin: "typed",
  previousDraftPrefix: null,
  msSinceLastDictationFinal: null,
  hasTrailingDictationMarker: false,
  targetThreadId: THREAD,
  composerThreadId: THREAD,
  hasWrongMessageCorrectionPrefix: false,
  ...overrides,
});

// Dictation input, not product copy: speech-to-text emits em dashes between clauses.
const EM_DASH = String.fromCodePoint(0x2014);

export const NO_CORRECTION: WrongMessageCorrection = { kind: "none" };
export const STANDALONE: WrongMessageCorrection = { kind: "standalone" };
export const replacement = (replacementText: string): WrongMessageCorrection => ({
  kind: "replacement",
  replacementText,
});

/** Labelled corrections under the owner's convention; also the planted-fault corpus. */
export const CORRECTION_CASES: ReadonlyArray<readonly [string, WrongMessageCorrection]> = [
  ["Wrong message", STANDALONE],
  ["wrong message.", STANDALONE],
  ["WRONG MESSAGE!", STANDALONE],
  ["Wrong Message...", STANDALONE],
  ["  wrong   message…  ", STANDALONE],
  ["Wrong message:", STANDALONE],
  ["\u200BWrong message.\u200B", STANDALONE],
  ["Wrong message. Wrong message.", STANDALONE],
  ["Wrong message. Run the focused tests instead.", replacement("Run the focused tests instead.")],
  ["wrong message, check the CI logs", replacement("check the CI logs")],
  [`Wrong message ${EM_DASH} deploy nothing yet`, replacement("deploy nothing yet")],
  [`Wrong message${EM_DASH}deploy nothing yet`, replacement("deploy nothing yet")],
  ["Wrong message - deploy nothing yet", replacement("deploy nothing yet")],
  ["Wrong message\nOpen the PR instead.", replacement("Open the PR instead.")],
  ["Wrong message.\n\n- first\n- second", replacement("- first\n- second")],
  ["Wrong message. Wrong message. Retry the build.", replacement("Retry the build.")],
  ['Wrong message. "Quoted" text stays.', replacement('"Quoted" text stays.')],
  ['"Wrong message"', NO_CORRECTION],
  ["'wrong message.'", NO_CORRECTION],
  ["“Wrong message” is my correction phrase.", NO_CORRECTION],
  ['Wrong message" is a phrase I use.', NO_CORRECTION],
  ["`Wrong message`", NO_CORRECTION],
  ["> Wrong message.", NO_CORRECTION],
  ["**Wrong message**", NO_CORRECTION],
  ["Wrong message?", NO_CORRECTION],
  ["Wrong message!? What happened", NO_CORRECTION],
  ["wrong message ? really", NO_CORRECTION],
  ["Wrong message handling is broken in the composer.", NO_CORRECTION],
  ["Wrong messages keep arriving.", NO_CORRECTION],
  ["Wrong message-based routing is flaky.", NO_CORRECTION],
  ["When I say wrong message, discard the previous one.", NO_CORRECTION],
  ["Please document the Wrong message convention.", NO_CORRECTION],
  ["Oops, wrong message.", NO_CORRECTION],
  ["wrongmessage", NO_CORRECTION],
  ["", NO_CORRECTION],
];

/** Drafts the generated sequences arm, covering every Guard A outcome the window reacts to. */
export const DRAFT_VARIANTS: ReadonlyArray<{
  readonly draft: SendDraft;
  readonly bypass: boolean;
}> = [
  { draft: draftOf(), bypass: false },
  {
    draft: draftOf({
      origin: "dictated",
      text: "Check the logs",
      msSinceLastDictationFinal: 2_000,
    }),
    bypass: false,
  },
  { draft: draftOf({ origin: "pasted", text: "pasted stack trace" }), bypass: false },
  { draft: draftOf({ composerThreadId: OTHER_THREAD }), bypass: false },
  { draft: draftOf({ text: "  \u200B \n" }), bypass: false },
  {
    draft: draftOf({ origin: "dictated", text: "Run lint", msSinceLastDictationFinal: 100 }),
    bypass: false,
  },
  { draft: draftOf({ text: "Wrong message." }), bypass: false },
  { draft: draftOf({ text: `wrong message ${EM_DASH} Please run lint instead.` }), bypass: false },
  { draft: draftOf({ text: "Ship it" }), bypass: true },
  {
    draft: draftOf({
      origin: "dictated",
      text: "Open the",
      msSinceLastDictationFinal: 5_000,
      hasTrailingDictationMarker: true,
    }),
    bypass: false,
  },
  { draft: draftOf({ text: '"Wrong message" is the correction phrase.' }), bypass: false },
  { draft: draftOf({ hasWrongMessageCorrectionPrefix: true }), bypass: false },
  { draft: draftOf({ composerThreadId: OTHER_THREAD, text: "Wrong message." }), bypass: false },
  { draft: draftOf({ composerThreadId: OTHER_THREAD }), bypass: true },
];

export const CONFIG_VARIANTS: ReadonlyArray<Partial<GraceConfig>> = [
  {},
  { dictatedGraceMs: 5_000 },
  { typedGraceMs: 2_000, dictatedGraceMs: 4_000 },
  { typedGraceMs: 0 },
  { dictatedGraceMs: Number.NaN },
  { typedGraceMs: 120_000, dictatedGraceMs: 999 },
];

export const SEND_IDS = ["s0", "s1", "s2", "s3", ""] as const;

/** One generated operation; times resolve against the window it reaches. */
export interface RawOp {
  /** 0–2 arm, 3 cancel, 4 edit, 5 hold, 6 resume, 7–8 tick. */
  readonly op: number;
  readonly id: number;
  readonly draft: number;
  /** 0 `commitAt - 1`, 1 `commitAt`, 2 `commitAt + 1`, 3 forward, 4 backward, 5 non-finite. */
  readonly time: number;
  readonly delta: number;
}

const resolveTime = (state: GraceWindowState, raw: RawOp) => {
  const clock = state.clock ?? T0;
  const commitAt = state.status === "armed" ? (state.pending?.commitAt ?? null) : null;
  switch (raw.time) {
    case 0:
      return commitAt === null ? clock + 1 : commitAt - 1;
    case 1:
      return commitAt ?? clock + raw.delta;
    case 2:
      return commitAt === null ? clock + raw.delta : commitAt + 1;
    case 4:
      return clock - (raw.delta % 2_000);
    case 5:
      return raw.delta % 3 === 0 ? Number.NaN : clock + raw.delta;
    default:
      return clock + raw.delta;
  }
};

const eventOf = (state: GraceWindowState, raw: RawOp): GraceEvent => {
  const now = resolveTime(state, raw);
  const sendId = SEND_IDS[raw.id % SEND_IDS.length]!;
  const op = raw.op % 9;
  if (op <= 2) {
    const variant = DRAFT_VARIANTS[raw.draft % DRAFT_VARIANTS.length]!;
    return variant.bypass
      ? { type: "arm", now, sendId, draft: variant.draft, bypassGrace: true }
      : { type: "arm", now, sendId, draft: variant.draft };
  }
  if (op >= 7) return { type: "tick", now };
  const type = (["cancel", "edit", "hold", "resume"] as const)[op - 3]!;
  return { type, now, sendId };
};

export type Step = (state: GraceWindowState, event: GraceEvent) => GraceStep;

export interface TraceEntry {
  readonly before: GraceWindowState;
  readonly event: GraceEvent;
  readonly step: GraceStep;
}

/** Runs resolved events through `step`. */
export const runEvents = (
  config: Partial<GraceConfig>,
  events: ReadonlyArray<GraceEvent>,
  step: Step = stepGraceWindow,
): ReadonlyArray<TraceEntry> => {
  let state = initialGraceWindow(config);
  const trace: Array<TraceEntry> = [];
  for (const event of events) {
    const result = step(state, event);
    trace.push({ before: state, event, step: result });
    state = result.state;
  }
  return trace;
};

/** Resolves generated operations against the real reducer, then runs them through `step`. */
export const eventsOf = (config: Partial<GraceConfig>, ops: ReadonlyArray<RawOp>) => {
  let state = initialGraceWindow(config);
  const events: Array<GraceEvent> = [];
  for (const raw of ops) {
    const event = eventOf(state, raw);
    events.push(event);
    state = stepGraceWindow(state, event).state;
  }
  return events;
};

const expectedGraceMs = (state: GraceWindowState, event: Extract<GraceEvent, { type: "arm" }>) => {
  if (event.bypassGrace === true) return 0;
  const configured =
    event.draft.origin === "dictated" ? state.config.dictatedGraceMs : state.config.typedGraceMs;
  if (isValidGraceMs(configured)) return configured;
  return event.draft.origin === "dictated" ? DEFAULT_DICTATED_GRACE_MS : DEFAULT_TYPED_GRACE_MS;
};

const dispatches = (step: GraceStep) =>
  step.effects.flatMap((effect) => (effect.type === "dispatch" ? [effect] : []));

/**
 * The first invariant one step violates, or null. Each is stated from the step's inputs, not from
 * the reducer's internals, so a wrong reducer cannot also bend the check.
 */
const stepViolation = ({ before, event, step }: TraceEntry): string | null => {
  const { state, effects, outcome } = step;
  const sent = dispatches(step);

  if (!Number.isFinite(event.now)) {
    return state === before && effects.length === 0 && outcome.type === "refused"
      ? null
      : "a non-finite time is refused and changes nothing";
  }
  const at = before.clock === null ? event.now : Math.max(before.clock, event.now);
  if (state.clock !== at) return "the clock never runs backwards";

  for (const [sendId, record] of before.settled) {
    const kept = state.settled.get(sendId);
    if (kept === undefined || JSON.stringify(kept) !== JSON.stringify(record)) {
      return "a settled send is never rewritten";
    }
  }
  for (const effect of sent) {
    if (effect.commitAt > at) return "nothing commits before its commitAt";
    if (before.settled.has(effect.sendId)) return "a settled send id never dispatches again";
  }
  if (new Set(sent.map((effect) => effect.sendId)).size !== sent.length) {
    return "one dispatch per send id";
  }

  const pending = before.pending;
  const dueNow =
    before.status === "armed" &&
    pending !== null &&
    pending.commitAt !== null &&
    pending.commitAt <= at;
  if (dueNow) {
    const first = effects[0];
    if (
      first?.type !== "dispatch" ||
      first.sendId !== pending.sendId ||
      first.commitAt !== pending.commitAt ||
      first.text !== pending.text ||
      first.threadId !== pending.threadId
    ) {
      return "a send commits in the step that reaches its commitAt";
    }
  }
  if (before.status === "held" && pending !== null) {
    const resumed = event.type === "resume" && event.sendId === pending.sendId;
    if (!resumed && sent.some((effect) => effect.sendId === pending.sendId)) {
      return "a held send never commits until resumed";
    }
  }
  for (const effect of sent) {
    if (effect.sendId === pending?.sendId) {
      const resumedEmpty =
        before.status === "held" &&
        event.type === "resume" &&
        event.sendId === pending.sendId &&
        pending.remainingMs === 0;
      if (!dueNow && !resumedEmpty) return "the pending send commits only when due";
      continue;
    }
    const ownArm =
      event.type === "arm" &&
      event.sendId === effect.sendId &&
      event.bypassGrace === true &&
      effect.commitAt === at &&
      event.draft.composerThreadId === event.draft.targetThreadId &&
      effect.threadId === event.draft.targetThreadId;
    if (!ownArm) return "only a due, armed send or an explicit bypass dispatches";
  }

  if (state.status === "armed" || state.status === "held") {
    if (state.pending === null) return "an armed or held window has a pending send";
    if ((state.status === "armed") !== (state.pending.commitAt !== null)) {
      return "only an armed send has a commitAt";
    }
    if (state.status === "armed" && state.pending.commitAt! <= at) {
      return "an armed send's countdown has time left";
    }
  } else if (state.pending !== null) {
    return "a settled window has no pending send";
  }

  if (!("sendId" in event)) return null;
  const { sendId } = event;
  const pendingAfterDue = dueNow ? null : pending;
  if (sendId.trim() === "") {
    return outcome.type === "refused" &&
      outcome.reason === "invalid_send_id" &&
      JSON.stringify(state.pending) === JSON.stringify(pendingAfterDue)
      ? null
      : "an invalid send id is refused and changes nothing";
  }
  const priorRecord = before.settled.get(sendId);
  const committedNow = dueNow && pending?.sendId === sendId;

  if (event.type === "arm") {
    if (priorRecord !== undefined || committedNow) {
      // Only the commit that fell due before the retry may send it.
      const own = sent.filter((effect) => effect.sendId === sendId).length;
      if (outcome.type !== "refused" || own > (committedNow ? 1 : 0)) {
        return "re-arming a settled send id is refused and sends nothing";
      }
      return null;
    }
    if (pendingAfterDue !== null && pendingAfterDue.sendId === sendId) {
      return outcome.type === "unchanged" &&
        JSON.stringify(state.pending) === JSON.stringify(pendingAfterDue)
        ? null
        : "re-arming the pending send changes nothing";
    }
    const draft = event.draft;
    if (draft.composerThreadId !== draft.targetThreadId) {
      return outcome.type === "refused" && !sent.some((effect) => effect.sendId === sendId)
        ? null
        : "a cross-thread draft is never armed";
    }
    if (outcome.type !== "accepted") return null;
    const armed = state.pending?.sendId === sendId ? state.pending : null;
    if (armed !== null) {
      if (armed.graceMs !== expectedGraceMs(before, event)) {
        return "the window is 3 s typed, the configured dictated window, 0 only on bypass";
      }
      if (event.bypassGrace !== true && armed.graceMs < MIN_GRACE_MS) {
        return "only an explicit bypass removes the window";
      }
      if (state.status === "armed" && armed.commitAt !== at + armed.graceMs) {
        return "an armed send commits one window after arming";
      }
    }
    const verdict = evaluateSendSafety(draft);
    if (armed !== null) {
      const held = state.status === "held" && armed.heldBy === "guard";
      if ((verdict.decision === "hold") !== held) return "Guard A holds exactly what it flags";
    }
    const correction = classifyWrongMessageCorrection(draft.text);
    const armedText = armed?.text ?? sent.find((effect) => effect.sendId === sendId)?.text;
    if (pendingAfterDue === null) {
      return armedText === undefined || armedText === draft.text
        ? null
        : "with nothing pending, the draft is sent as written";
    }
    const record = state.settled.get(pendingAfterDue.sendId);
    if (correction.kind === "none") return "only a correction displaces the pending send";
    if (record?.outcome !== "cancelled" || record.by !== sendId) {
      return "a correction cancels the pending send it corrects";
    }
    if (sent.some((effect) => effect.sendId === pendingAfterDue.sendId)) {
      return "a corrected send is never dispatched";
    }
    if (correction.kind === "standalone") {
      return state.settled.get(sendId)?.outcome === "absorbed" && armedText === undefined
        ? null
        : "a standalone correction of an unsent message sends nothing";
    }
    return armedText === correction.replacementText
      ? null
      : "a replacement sends only the intended message";
  }

  if (priorRecord?.outcome === "committed" || committedNow) {
    return outcome.type === "refused" && outcome.reason === "already_committed"
      ? null
      : "a late request for a committed send is refused as already committed";
  }
  if (priorRecord !== undefined) {
    return outcome.type === "refused" ? null : "a request for a settled send is refused";
  }
  if (pendingAfterDue === null || pendingAfterDue.sendId !== sendId) {
    return outcome.type === "refused" &&
      outcome.reason === "unknown_send" &&
      JSON.stringify(state.pending) === JSON.stringify(pendingAfterDue)
      ? null
      : "a request for another send id leaves the pending send alone";
  }
  const live = pendingAfterDue;
  switch (event.type) {
    case "cancel":
    case "edit": {
      const record = state.settled.get(sendId);
      const expected = event.type === "cancel" ? "cancelled" : "editing";
      if (
        outcome.type !== "accepted" ||
        state.status !== expected ||
        record?.outcome !== expected
      ) {
        return "Cancel or Edit before commitAt always wins";
      }
      if (sent.length > 0) return "Cancel or Edit sends nothing";
      if (record.at !== at) return "Cancel or Edit settles when it arrives";
      if (event.type === "edit") {
        const restored = effects.some(
          (effect) =>
            effect.type === "restore_draft" &&
            effect.sendId === sendId &&
            effect.text === live.draftText,
        );
        if (!restored) return "Edit returns the draft to the composer";
      }
      return null;
    }
    case "hold": {
      if (state.status !== "held") return "Hold pauses the countdown";
      if (
        before.status === "armed" &&
        live.commitAt !== null &&
        state.pending?.remainingMs !== live.commitAt - at
      ) {
        return "Hold keeps the countdown left";
      }
      return null;
    }
    case "resume": {
      if (before.status === "armed") return outcome.type === "unchanged" ? null : "resume is idle";
      if (live.remainingMs === 0) {
        return sent.some((effect) => effect.sendId === sendId) ? null : "resume with 0 commits";
      }
      return state.status === "armed" && state.pending?.commitAt === at + live.remainingMs
        ? null
        : "Resume continues the countdown it had left";
    }
  }
};

/** The first violation in a trace, including those spanning steps. */
export const traceViolation = (trace: ReadonlyArray<TraceEntry>): string | null => {
  const sent = new Set<string>();
  for (const entry of trace) {
    const violation = stepViolation(entry);
    if (violation !== null) return violation;
    for (const effect of entry.step.effects) {
      if (effect.type !== "dispatch") continue;
      if (sent.has(effect.sendId)) return "a send id dispatches at most once";
      sent.add(effect.sendId);
    }
  }
  return null;
};

/** Deterministic 32-bit generator for the fixed planted-fault corpus. */
export const seededOps = (seed: number, count: number, length: number) => {
  let a = seed >>> 0;
  const next = (bound: number) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % bound;
  };
  return Array.from({ length: count }, () =>
    Array.from({ length }, (): RawOp => ({
      op: next(9),
      id: next(SEND_IDS.length),
      draft: next(DRAFT_VARIANTS.length),
      time: next(6),
      delta: next(8_000),
    })),
  );
};
