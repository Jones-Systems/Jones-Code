/**
 * The send grace window: a pure reducer, over explicit epoch-millisecond times, for one composer's
 * countdown between Send and dispatch. It holds at most one pending send and remembers every send
 * id it settled, so a retry or race never sends twice. Effects are data; dark until wired.
 */
import {
  evaluateSendSafety,
  type DraftOrigin,
  type SendDraft,
  type SendSafetyHoldReason,
  type SendSafetyRefusalReason,
} from "./sendSafetyGuard.ts";

export type GraceStatus = "idle" | "armed" | "held" | "cancelled" | "editing" | "committed";

export const DEFAULT_TYPED_GRACE_MS = 3_000;
export const DEFAULT_DICTATED_GRACE_MS = 5_000;
/**
 * Configured windows outside this range are ignored in favour of the default. Only an explicit
 * `bypassGrace: true` sends without a window.
 */
export const MIN_GRACE_MS = 1_000;
export const MAX_GRACE_MS = 60_000;
const MAX_SEND_ID_LENGTH = 256;

export interface GraceConfig {
  /** The window for typed and pasted drafts. */
  readonly typedGraceMs: number;
  readonly dictatedGraceMs: number;
}

export const DEFAULT_GRACE_CONFIG: GraceConfig = {
  typedGraceMs: DEFAULT_TYPED_GRACE_MS,
  dictatedGraceMs: DEFAULT_DICTATED_GRACE_MS,
};

export const isValidGraceMs = (ms: number) =>
  Number.isSafeInteger(ms) && ms >= MIN_GRACE_MS && ms <= MAX_GRACE_MS;

/** The window for one send. Zero only for `bypassGrace === true`; a truthy non-boolean is not. */
export const resolveGraceMs = (
  origin: DraftOrigin,
  config: GraceConfig,
  bypassGrace: boolean | undefined,
) => {
  if (bypassGrace === true) return 0;
  if (origin === "dictated") {
    return isValidGraceMs(config.dictatedGraceMs)
      ? config.dictatedGraceMs
      : DEFAULT_DICTATED_GRACE_MS;
  }
  return isValidGraceMs(config.typedGraceMs) ? config.typedGraceMs : DEFAULT_TYPED_GRACE_MS;
};

export interface PendingSend {
  readonly sendId: string;
  readonly threadId: string;
  /** What a commit sends: the draft, or the replacement after a "Wrong message" correction. */
  readonly text: string;
  /** The draft as composed, which Edit returns to the composer. */
  readonly draftText: string;
  readonly origin: DraftOrigin;
  readonly graceMs: number;
  readonly armedAt: number;
  /** When the countdown ends and the send commits. Null while held. */
  readonly commitAt: number | null;
  /** The countdown left. Resume restarts it from here. */
  readonly remainingMs: number;
  /** Who holds it: the owner, or Guard A until the owner confirms. Null while armed. */
  readonly heldBy: "owner" | "guard" | null;
  /** The confirmable Guard A reasons that held the send when it was armed. */
  readonly guardReasons: ReadonlyArray<SendSafetyHoldReason>;
  /** The pending send a "Wrong message" correction cancelled in favour of this one. */
  readonly supersedes: string | null;
}

/**
 * `absorbed` is a standalone "Wrong message" that cancelled the pending send it corrected and has
 * nothing of its own to send.
 */
export type SettledOutcome = "committed" | "cancelled" | "editing" | "absorbed";

export interface SettledSend {
  readonly sendId: string;
  readonly outcome: SettledOutcome;
  /** When it settled. A commit settles at its `commitAt`, even when observed later. */
  readonly at: number;
  /** The correction that cancelled it, if one did. */
  readonly by: string | null;
}

export interface GraceWindowState {
  readonly status: GraceStatus;
  /** The send in its window: present exactly when armed or held. */
  readonly pending: PendingSend | null;
  /** The most recent settled send. */
  readonly last: SettledSend | null;
  /** Every send id this window settled. It only grows, and a record never changes. */
  readonly settled: ReadonlyMap<string, SettledSend>;
  /** The latest time observed. Events earlier than it are treated as arriving at it. */
  readonly clock: number | null;
  readonly config: GraceConfig;
}

export const initialGraceWindow = (config: Partial<GraceConfig> = {}): GraceWindowState => ({
  status: "idle",
  pending: null,
  last: null,
  settled: new Map(),
  clock: null,
  config: { ...DEFAULT_GRACE_CONFIG, ...config },
});

export type GraceEvent =
  | {
      readonly type: "arm";
      readonly now: number;
      readonly sendId: string;
      readonly draft: SendDraft;
      readonly bypassGrace?: boolean;
    }
  | {
      readonly type: "cancel" | "edit" | "hold" | "resume";
      readonly now: number;
      readonly sendId: string;
    }
  | { readonly type: "tick"; readonly now: number };

export type GraceEffect =
  | {
      readonly type: "dispatch";
      readonly sendId: string;
      readonly threadId: string;
      readonly text: string;
      readonly origin: DraftOrigin;
      readonly commitAt: number;
      readonly supersedes: string | null;
    }
  | { readonly type: "restore_draft"; readonly sendId: string; readonly text: string }
  /** The countdown now ends at `at`: a driver should tick then. Earlier wakes are harmless. */
  | { readonly type: "wake_at"; readonly sendId: string; readonly at: number };

export type GraceRefusal =
  | { readonly type: "refused"; readonly reason: "invalid_time" | "invalid_send_id" }
  | { readonly type: "refused"; readonly reason: "unknown_send"; readonly sendId: string }
  | { readonly type: "refused"; readonly reason: "send_pending"; readonly pendingSendId: string }
  | {
      readonly type: "refused";
      readonly reason: "guard_refused";
      readonly guardReasons: ReadonlyArray<SendSafetyRefusalReason>;
    }
  | {
      readonly type: "refused";
      readonly reason: "guard_hold";
      readonly guardReasons: ReadonlyArray<SendSafetyHoldReason>;
    }
  | {
      readonly type: "refused";
      readonly reason: "already_committed" | "already_cancelled" | "already_editing";
      readonly settled: SettledSend;
    };

export type GraceOutcome =
  | { readonly type: "accepted"; readonly from: GraceStatus; readonly to: GraceStatus }
  | { readonly type: "unchanged"; readonly status: GraceStatus }
  | GraceRefusal;

export interface GraceStep {
  readonly state: GraceWindowState;
  /**
   * In order. A send whose countdown ended by the event's time commits before the event applies,
   * so a late Cancel still sees, and reports, the commit.
   */
  readonly effects: ReadonlyArray<GraceEffect>;
  /** The outcome of the event itself. */
  readonly outcome: GraceOutcome;
}

interface Applied {
  readonly state: GraceWindowState;
  readonly effects: ReadonlyArray<GraceEffect>;
  readonly outcome: "accepted" | GraceOutcome;
}

const NONE: ReadonlyArray<GraceEffect> = [];

const refuse = (state: GraceWindowState, outcome: GraceRefusal): Applied => ({
  state,
  effects: NONE,
  outcome,
});

const isValidSendId = (sendId: unknown): sendId is string =>
  typeof sendId === "string" && sendId.trim() !== "" && sendId.length <= MAX_SEND_ID_LENGTH;

const refusalFor = (record: SettledSend): GraceRefusal => ({
  type: "refused",
  reason:
    record.outcome === "committed"
      ? "already_committed"
      : record.outcome === "editing"
        ? "already_editing"
        : "already_cancelled",
  settled: record,
});

const withSettled = (
  state: GraceWindowState,
  records: ReadonlyArray<SettledSend>,
  status: GraceStatus,
  last: SettledSend,
): GraceWindowState => {
  const settled = new Map(state.settled);
  for (const record of records) settled.set(record.sendId, record);
  return { ...state, status, pending: null, last, settled };
};

/** Commits the pending send if its countdown has ended by `at`. Held sends never commit. */
const commitDue = (state: GraceWindowState, at: number) => {
  const pending = state.pending;
  if (state.status !== "armed" || pending === null || pending.commitAt === null) {
    return { state, effects: NONE };
  }
  if (at < pending.commitAt) return { state, effects: NONE };
  const record: SettledSend = {
    sendId: pending.sendId,
    outcome: "committed",
    at: pending.commitAt,
    by: null,
  };
  const effect: GraceEffect = {
    type: "dispatch",
    sendId: pending.sendId,
    threadId: pending.threadId,
    text: pending.text,
    origin: pending.origin,
    commitAt: pending.commitAt,
    supersedes: pending.supersedes,
  };
  return { state: withSettled(state, [record], "committed", record), effects: [effect] };
};

const arm = (
  state: GraceWindowState,
  event: Extract<GraceEvent, { type: "arm" }>,
  at: number,
): Applied => {
  const { sendId, draft } = event;
  const record = state.settled.get(sendId);
  if (record !== undefined) return refuse(state, refusalFor(record));
  const pending = state.pending;
  // A retry of the send already in its window changes nothing, not even its countdown.
  if (pending?.sendId === sendId) {
    return { state, effects: NONE, outcome: { type: "unchanged", status: state.status } };
  }

  const verdict = evaluateSendSafety(draft);
  if (verdict.decision === "refuse") {
    return refuse(state, {
      type: "refused",
      reason: "guard_refused",
      guardReasons: verdict.reasons,
    });
  }
  if (verdict.decision === "hold" && !verdict.confirmable) {
    return refuse(state, { type: "refused", reason: "guard_hold", guardReasons: verdict.reasons });
  }

  let base = state;
  let text = draft.text;
  let supersedes: string | null = null;
  if (pending !== null) {
    // Only a "Wrong message" correction may displace the pending send: it cancels it unsent.
    if (verdict.correction.kind === "none") {
      return refuse(state, {
        type: "refused",
        reason: "send_pending",
        pendingSendId: pending.sendId,
      });
    }
    const cancelled: SettledSend = { sendId: pending.sendId, outcome: "cancelled", at, by: sendId };
    if (verdict.correction.kind === "standalone") {
      const absorbed: SettledSend = { sendId, outcome: "absorbed", at, by: null };
      return {
        state: withSettled(state, [cancelled, absorbed], "cancelled", cancelled),
        effects: NONE,
        outcome: "accepted",
      };
    }
    // The corrected message never left, so only the replacement is sent, without the phrase that
    // would make the agent discard the owner's previous, valid message.
    base = withSettled(state, [cancelled], "cancelled", cancelled);
    text = verdict.correction.replacementText;
    supersedes = pending.sendId;
  }

  const graceMs = resolveGraceMs(draft.origin, state.config, event.bypassGrace);
  const held = verdict.decision === "hold";
  const next: PendingSend = {
    sendId,
    threadId: draft.targetThreadId,
    text,
    draftText: draft.text,
    origin: draft.origin,
    graceMs,
    armedAt: at,
    commitAt: held ? null : at + graceMs,
    remainingMs: graceMs,
    heldBy: held ? "guard" : null,
    guardReasons: held ? verdict.reasons : [],
    supersedes,
  };
  return {
    state: { ...base, status: held ? "held" : "armed", pending: next },
    effects: held || graceMs === 0 ? NONE : [{ type: "wake_at", sendId, at: at + graceMs }],
    outcome: "accepted",
  };
};

const control = (
  state: GraceWindowState,
  event: Extract<GraceEvent, { type: "cancel" | "edit" | "hold" | "resume" }>,
  at: number,
): Applied => {
  const { sendId } = event;
  const record = state.settled.get(sendId);
  if (record !== undefined) return refuse(state, refusalFor(record));
  const pending = state.pending;
  if (pending === null || pending.sendId !== sendId) {
    return refuse(state, { type: "refused", reason: "unknown_send", sendId });
  }
  const unchanged: Applied = {
    state,
    effects: NONE,
    outcome: { type: "unchanged", status: state.status },
  };

  switch (event.type) {
    case "cancel": {
      const cancelled: SettledSend = { sendId, outcome: "cancelled", at, by: null };
      return {
        state: withSettled(state, [cancelled], "cancelled", cancelled),
        effects: NONE,
        outcome: "accepted",
      };
    }
    case "edit": {
      const editing: SettledSend = { sendId, outcome: "editing", at, by: null };
      return {
        state: withSettled(state, [editing], "editing", editing),
        effects: [{ type: "restore_draft", sendId, text: pending.draftText }],
        outcome: "accepted",
      };
    }
    case "hold": {
      if (state.status !== "armed" || pending.commitAt === null) return unchanged;
      // commitDue ran first, so the countdown has time left.
      const next = { ...pending, commitAt: null, remainingMs: pending.commitAt - at };
      return {
        state: { ...state, status: "held", pending: { ...next, heldBy: "owner" } },
        effects: NONE,
        outcome: "accepted",
      };
    }
    case "resume": {
      if (state.status !== "held") return unchanged;
      const commitAt = at + pending.remainingMs;
      return {
        state: { ...state, status: "armed", pending: { ...pending, commitAt, heldBy: null } },
        effects: pending.remainingMs === 0 ? NONE : [{ type: "wake_at", sendId, at: commitAt }],
        outcome: "accepted",
      };
    }
  }
};

/**
 * Applies one event at a finite time; an earlier time counts as the latest observed. A send commits
 * exactly at `commitAt`, and Cancel or Edit before then always wins. Held sends wait for Resume.
 * A settled send id is final: later events are refused with its outcome and never send again.
 */
export const stepGraceWindow = (state: GraceWindowState, event: GraceEvent): GraceStep => {
  if (!Number.isFinite(event.now)) {
    return { state, effects: NONE, outcome: { type: "refused", reason: "invalid_time" } };
  }
  const at = state.clock === null ? event.now : Math.max(state.clock, event.now);
  const due = commitDue({ ...state, clock: at }, at);
  if (event.type === "tick") {
    return {
      state: due.state,
      effects: due.effects,
      outcome:
        due.effects.length > 0
          ? { type: "accepted", from: state.status, to: due.state.status }
          : { type: "unchanged", status: state.status },
    };
  }
  if (!isValidSendId(event.sendId)) {
    return {
      state: due.state,
      effects: due.effects,
      outcome: { type: "refused", reason: "invalid_send_id" },
    };
  }
  const applied = event.type === "arm" ? arm(due.state, event, at) : control(due.state, event, at);
  // A zero-length window (bypass, or resume with nothing left) commits within the same step.
  const after = commitDue(applied.state, at);
  return {
    state: after.state,
    effects: [...due.effects, ...applied.effects, ...after.effects],
    outcome:
      applied.outcome === "accepted"
        ? { type: "accepted", from: due.state.status, to: after.state.status }
        : applied.outcome,
  };
};
