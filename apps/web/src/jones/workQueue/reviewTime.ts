import {
  VOICE_REVIEW_DEFAULT_HOLD_SECONDS,
  VOICE_REVIEW_MAX_HOLD_SECONDS,
  type EnvironmentId,
  type VoiceReviewHoldSettings,
  type VoiceReviewHoldSettingsPayload,
} from "@t3tools/contracts";
import { msg } from "gt-react";
import { createContext, useContext, useSyncExternalStore } from "react";
import { m } from "../../i18n/messages";

/**
 * Review time is how long a new voice prompt waits in Pending before its source sends it.
 * Zero turns the countdown off: prompts then wait until someone sends them. The value lives on
 * the prompt source, so it is read and written there; nothing here sends, routes or approves.
 */
export const REVIEW_TIME_PRESETS = [5, 10, 15, 30] as const;
export const REVIEW_TIME_MAX_SECONDS = VOICE_REVIEW_MAX_HOLD_SECONDS;
export const REVIEW_TIME_DEFAULT_SECONDS = VOICE_REVIEW_DEFAULT_HOLD_SECONDS;

/** Version 2 of the voice review capability adds the review time routes. */
export const REVIEW_TIME_CAPABILITY_VERSION = 2;

export type ReviewTimeState =
  | { readonly status: "loading" }
  /** The server or its prompt source predates review time; prompts keep the source's timer. */
  | { readonly status: "unsupported" }
  | { readonly status: "failed" }
  | { readonly status: "ready"; readonly settings: VoiceReviewHoldSettings };

export type ReviewTimeSaveOutcome =
  | { readonly kind: "saved"; readonly settings: VoiceReviewHoldSettings }
  /** Another reviewer changed review time first; settings is the value now in effect. */
  | { readonly kind: "conflict"; readonly settings: VoiceReviewHoldSettings | null }
  | { readonly kind: "forbidden" }
  /** Not saved; settings is the value a fresh read confirmed is still in effect. */
  | { readonly kind: "failed"; readonly settings: VoiceReviewHoldSettings | null };

export interface ReviewTimeApi {
  readonly read: () => Promise<VoiceReviewHoldSettings | null>;
  readonly update: (payload: VoiceReviewHoldSettingsPayload) => Promise<VoiceReviewHoldSettings>;
}

const errorTag = (error: unknown) =>
  typeof error === "object" && error !== null && "_tag" in error ? String(error._tag) : null;

/** Compact form for a button: "30s", "Off", or minutes for a source's older, longer timer. */
export function formatReviewTimeShort(seconds: number) {
  if (seconds === 0) return m(msg("Off"));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes} min` : `${minutes}:${String(rest).padStart(2, "0")}`;
}

/** A spoken-length duration for sentences: "30 seconds", "1 second", "3 minutes". */
export function formatReviewTimeLong(seconds: number) {
  if (seconds < 60 || seconds % 60 !== 0)
    return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
  const minutes = seconds / 60;
  return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

/** A countdown label: seconds below a minute, m:ss above, so older 3–5 minute timers stay readable. */
export function formatCountdown(seconds: number) {
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function clampReviewTime(value: number) {
  if (!Number.isFinite(value)) return REVIEW_TIME_DEFAULT_SECONDS;
  return Math.min(REVIEW_TIME_MAX_SECONDS, Math.max(1, Math.round(value)));
}

/**
 * Per-environment review time, shared by the page control and the pending lists' copy. One
 * instance per Prompts page; each environment's reader registers its API while mounted.
 */
export class ReviewTimeStore {
  private states: ReadonlyMap<EnvironmentId, ReviewTimeState> = new Map();
  private readonly apis = new Map<EnvironmentId, ReviewTimeApi>();
  private readonly sequence = new Map<EnvironmentId, number>();
  private readonly listeners = new Set<() => void>();

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = () => this.states;

  private set(environmentId: EnvironmentId, state: ReviewTimeState | null) {
    const next = new Map(this.states);
    if (state === null) next.delete(environmentId);
    else next.set(environmentId, state);
    this.states = next;
    for (const listener of this.listeners) listener();
  }

  /** Registers an environment's reader; an unsupported environment is never asked. */
  attach(environmentId: EnvironmentId, api: ReviewTimeApi | null) {
    if (api === null) {
      this.apis.delete(environmentId);
      this.set(environmentId, { status: "unsupported" });
    } else {
      this.apis.set(environmentId, api);
      void this.load(environmentId);
    }
    return () => {
      if (api !== null && this.apis.get(environmentId) !== api) return;
      this.apis.delete(environmentId);
      this.sequence.set(environmentId, (this.sequence.get(environmentId) ?? 0) + 1);
      this.set(environmentId, null);
    };
  }

  /** Reads the value in effect. A failed re-read keeps a value already shown. */
  async load(environmentId: EnvironmentId): Promise<VoiceReviewHoldSettings | null> {
    const api = this.apis.get(environmentId);
    if (!api) return null;
    const request = (this.sequence.get(environmentId) ?? 0) + 1;
    this.sequence.set(environmentId, request);
    const current = this.states.get(environmentId);
    if (current?.status !== "ready") this.set(environmentId, { status: "loading" });
    const latest = () => this.sequence.get(environmentId) === request;
    try {
      const settings = await api.read();
      if (latest())
        this.set(
          environmentId,
          settings === null ? { status: "unsupported" } : { status: "ready", settings },
        );
      return settings;
    } catch {
      if (latest() && this.states.get(environmentId)?.status !== "ready")
        this.set(environmentId, { status: "failed" });
      return null;
    }
  }

  /**
   * Saves only against the revision the person saw. A response the source did not confirm is
   * never shown as saved: the outcome comes from the response or from a fresh read.
   */
  async save(
    environmentId: EnvironmentId,
    holdSeconds: number,
    expectedRevision: number,
  ): Promise<ReviewTimeSaveOutcome> {
    const api = this.apis.get(environmentId);
    if (!api) return { kind: "failed", settings: null };
    try {
      const settings = await api.update({
        hold_seconds: holdSeconds,
        expected_revision: expectedRevision,
      });
      this.sequence.set(environmentId, (this.sequence.get(environmentId) ?? 0) + 1);
      this.set(environmentId, { status: "ready", settings });
      return { kind: "saved", settings };
    } catch (error) {
      const tag = errorTag(error);
      if (tag === "VoiceReviewForbiddenError") return { kind: "forbidden" };
      const settings = await this.load(environmentId);
      if (tag === "VoiceReviewConflictError") return { kind: "conflict", settings };
      // The write may have landed before the response was lost; a read that shows it confirms it.
      if (
        settings !== null &&
        settings.revision > expectedRevision &&
        settings.hold_seconds === holdSeconds
      )
        return { kind: "saved", settings };
      if (settings !== null && settings.revision > expectedRevision)
        return { kind: "conflict", settings };
      return { kind: "failed", settings };
    }
  }
}

export const ReviewTimeContext = createContext<ReviewTimeStore | null>(null);

const emptyStates: ReadonlyMap<EnvironmentId, ReviewTimeState> = new Map();
const noopSubscribe = () => () => undefined;

/** Review time states for every attached environment; empty outside a Prompts page. */
export function useReviewTimeStates() {
  const store = useContext(ReviewTimeContext);
  return useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    store?.getSnapshot ?? (() => emptyStates),
    store?.getSnapshot ?? (() => emptyStates),
  );
}

export function useReviewTime(environmentId: EnvironmentId): ReviewTimeState | undefined {
  return useReviewTimeStates().get(environmentId);
}
