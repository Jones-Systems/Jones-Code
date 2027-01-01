import { PreviewAutomationControlReason } from "@t3tools/contracts/previewAutomation";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { drainNavigations } from "../jones/previewHandoff/SubmissionSettle.ts";
import { DisconnectHold } from "../jones/previewHandoff/DisconnectHold.ts";
import type {
  PreviewHandoffOutcome,
  PreviewStreamControlPhase,
} from "@t3tools/contracts/jones/browserHandoff";

export class BrowserControlInterrupted extends Schema.TaggedError<BrowserControlInterrupted>()(
  "BrowserControlInterrupted",
  {
    message: Schema.String.pipe(
      Schema.withConstructorDefault(
        Effect.succeed("Browser control changed. Refresh the snapshot before trying again."),
      ),
    ),
    reason: PreviewAutomationControlReason.pipe(
      Schema.withConstructorDefault(Effect.succeed("interrupted" as const)),
    ),
  },
) {}

const settle = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    () => undefined,
  );

/** Reserves control immediately, but drains running work before the new owner can act. */
export class SessionControl {
  private agent_: string | null;
  private readonly onGenerationChange: () => void;
  private readonly around: <A>(
    run: () => Promise<A>,
    agent: boolean,
    leavesPage: boolean,
  ) => Promise<A>;
  private tail: Promise<unknown> = Promise.resolve();
  private latestHuman: {
    entry: { viewerId: string; key: string; input: unknown; run: (input: never) => Promise<void> };
    result: Promise<void>;
  } | null = null;
  private pending: Promise<void> | null = null;
  private readonly handoff = new Set<Promise<void>>();
  private owner: string | null = null;
  private releasingViewer: string | null = null;
  private releaseAbort: AbortController | undefined;
  private readonly hold = new DisconnectHold();
  private phase_: PreviewStreamControlPhase = "idle";
  private outcome: PreviewHandoffOutcome | undefined;
  private epoch = 0;
  private closed = false;

  constructor(
    agentId: string | null,
    onGenerationChange: () => void = () => {},
    /** Wraps each piece of work once its turn comes, so the page paints for it. */
    around: <A>(run: () => Promise<A>, agent: boolean, leavesPage: boolean) => Promise<A> = (run) =>
      run(),
  ) {
    this.agent_ = agentId;
    this.onGenerationChange = onGenerationChange;
    this.around = around;
  }

  get agentId() {
    return this.agent_;
  }

  /**
   * Jones: claims an unowned tab or passes it on from a session that ended. Work the old session
   * still has queued then fails its ownership check. A person's control always wins.
   */
  inherit(from: string | null, to: string) {
    if (this.closed || this.owner !== null || this.held || this.agent_ !== from) return false;
    this.agent_ = to;
    return true;
  }

  get controller() {
    return this.owner;
  }

  get held() {
    return this.hold.active;
  }
  get phase() {
    return this.held ? ("disconnect-hold" as const) : this.phase_;
  }
  get handoffStatus() {
    return {
      phase: this.phase,
      ...(this.outcome === undefined ? {} : { handoffOutcome: this.outcome }),
      ...(this.held ? { holdRemainingMs: this.hold.remainingMs } : {}),
    };
  }

  get isOpen() {
    return !this.closed;
  }

  get generation() {
    return this.epoch;
  }

  private enqueue<A>(run: () => Promise<A>, agent = false, leavesPage = false): Promise<A> {
    this.latestHuman = null;
    const result = this.tail.then(() => this.around(run, agent, leavesPage));
    this.tail = result.then(
      () => this.pending,
      () => this.pending,
    );
    return result;
  }

  /** An action can respond before its navigation commits, while later actions still wait. */
  track(work: Promise<unknown>) {
    const pending = Promise.all([this.pending, settle(work)]).then(() => {
      if (this.pending === pending) this.pending = null;
    });
    this.pending = pending;
  }

  /** Viewer input stays responsive, but control handoffs still drain its navigations. */
  trackUntilHandoff(work: Promise<unknown>) {
    const settled = settle(work).finally(() => {
      this.handoff.delete(settled);
    });
    this.handoff.add(settled);
  }

  get hasPendingViewerNavigation() {
    return this.handoff.size > 0;
  }

  get hasPendingNavigation() {
    return this.pending !== null || this.hasPendingViewerNavigation;
  }

  assertOpen() {
    if (this.closed)
      throw new BrowserControlInterrupted({
        message: "This browser tab is closed.",
        reason: "closed",
      });
  }

  private changeOwner(owner: string | null) {
    this.latestHuman = null;
    this.owner = owner;
    this.epoch++;
    this.onGenerationChange();
  }

  /** Jones: drops queued agent work and makes agents look again, though nobody took control. */
  interrupt() {
    if (!this.closed && this.owner === null) this.changeOwner(null);
  }

  private async action<A>(
    allowed: () => boolean,
    run: () => Promise<A>,
    deadlineMs?: number,
    leavesPage = false,
  ) {
    this.assertOpen();
    if (!allowed())
      throw new BrowserControlInterrupted({ message: "You do not control this browser tab." });
    const epoch = this.epoch;
    // Only agents act while nobody controls the tab.
    const agent = this.owner === null;
    return this.enqueue(
      async () => {
        this.assertOpen();
        if (epoch !== this.epoch || !allowed()) throw new BrowserControlInterrupted();
        if (deadlineMs !== undefined && performance.now() >= deadlineMs) {
          throw new DOMException(
            "This browser request expired before it could start.",
            "TimeoutError",
          );
        }
        return run();
      },
      agent,
      leavesPage,
    );
  }

  agentMayAct(agentId: string) {
    return this.agentId === null || this.agentId === agentId;
  }

  /** `leavesPage` says the work navigates away, so it needs nothing from the page shown now. */
  agent<A>(agentId: string, run: () => Promise<A>, deadlineMs?: number, leavesPage = false) {
    if (!this.agentMayAct(agentId))
      return Promise.reject(
        new BrowserControlInterrupted({
          message: "This tab belongs to another agent.",
          reason: "agentMismatch",
        }),
      );
    if (this.owner !== null || this.held)
      return Promise.reject(
        new BrowserControlInterrupted({
          message: "A human controls this tab.",
          reason: "humanControl",
        }),
      );
    return this.action(
      () => this.agentMayAct(agentId) && this.owner === null,
      run,
      deadlineMs,
      leavesPage,
    );
  }

  agentCanActNow(agentId: string) {
    return this.agentMayAct(agentId) && this.owner === null && !this.held;
  }

  /** Read without control or queueing so agents can observe without delaying human input. */
  observe<A>(run: () => Promise<A>) {
    this.assertOpen();
    return this.around(run, true, false);
  }

  async system<A>(run: () => Promise<A>) {
    this.assertOpen();
    return this.enqueue(async () => {
      this.assertOpen();
      return run();
    });
  }

  acceptsInput(viewerId: string) {
    return !this.closed && this.owner === viewerId && this.releasingViewer === null;
  }

  human<A>(viewerId: string, run: () => Promise<A>) {
    // Admission only. Earlier work must still pass its queued ownership check.
    if (this.releasingViewer !== null) return Promise.reject<A>(new BrowserControlInterrupted());
    return this.action(() => this.owner === viewerId, run);
  }

  /**
   * Merge into only adjacent waiting work with the same key; the running action and
   * intervening actions keep their order. Work sharing a key must share its input type.
   */
  humanLatest<A>(
    viewerId: string,
    key: string,
    input: A,
    run: (input: A) => Promise<void>,
    merge: (waiting: A, next: A) => A = (_waiting, next) => next,
  ): Promise<void> {
    if (!this.acceptsInput(viewerId)) return this.human(viewerId, () => run(input));
    const latest = this.latestHuman;
    if (latest?.entry.viewerId === viewerId && latest.entry.key === key) {
      latest.entry.input = merge(latest.entry.input as A, input);
      latest.entry.run = run;
      return latest.result;
    }
    const entry = { viewerId, key, input, run };
    const result = this.human(viewerId, async () => {
      if (this.latestHuman?.entry === entry) this.latestHuman = null;
      await entry.run(entry.input);
    });
    this.latestHuman = { entry, result };
    return result;
  }

  async take(viewerId: string) {
    this.assertOpen();
    if (this.owner !== null && this.owner !== viewerId) {
      throw new BrowserControlInterrupted({ message: "Another viewer controls this browser tab." });
    }
    if (!this.held && this.owner === null) this.outcome = undefined;
    this.hold.clear();
    if (this.owner !== viewerId) this.changeOwner(viewerId);
    return this.human(viewerId, async () => {});
  }

  cancelRelease(viewerId: string) {
    if (this.releasingViewer !== viewerId) return false;
    this.releaseAbort?.abort();
    this.releasingViewer = null;
    this.phase_ = "idle";
    return true;
  }

  async release(
    viewerId: string,
    afterDrain: (
      signal: AbortSignal,
      deadline: number,
    ) => Promise<PreviewHandoffOutcome | void> = async () => {},
    changed: () => void = () => {},
    beforeNavigationDrain?: () => Promise<void>,
  ) {
    this.assertOpen();
    if (this.owner !== viewerId || this.releasingViewer !== null) {
      throw new BrowserControlInterrupted({
        message: "Only the controlling viewer can release this browser tab.",
      });
    }
    const releaseEpoch = this.epoch;
    const abort = new AbortController();
    this.releaseAbort = abort;
    this.releasingViewer = viewerId;
    this.phase_ = "releasing-input";
    const current = () =>
      !abort.signal.aborted && this.epoch === releaseEpoch && this.releasingViewer === viewerId;
    try {
      await this.enqueue(async () => {
        if (!current()) return;
        this.phase_ = "releasing-navigation";
        changed();
        if (beforeNavigationDrain) await beforeNavigationDrain();
        if (!current()) return;
        const deadline = performance.now() + 5200;
        await drainNavigations(this.handoff, abort.signal, deadline);
        if (!current()) return;
        const outcome = await afterDrain(abort.signal, deadline);
        if (!current()) return;
        // A reconnect cannot prove what an earlier submission did.
        if (this.outcome !== "unknown")
          this.outcome =
            this.hasPendingViewerNavigation && outcome !== "unknown"
              ? "still-loading"
              : (outcome ?? "settled");
        this.releasingViewer = null;
        this.phase_ = "idle";
        this.changeOwner(null);
      });
    } finally {
      if (current()) this.cancelRelease(viewerId);
      if (this.releaseAbort === abort) this.releaseAbort = undefined;
    }
  }

  async disconnect(viewerId: string, afterDrain?: () => Promise<void>, onHoldExpired?: () => void) {
    if (this.closed || this.owner !== viewerId) return;
    this.cancelRelease(viewerId);
    if (onHoldExpired) {
      this.outcome = "unknown";
      this.hold.start(() => {
        this.interrupt();
        onHoldExpired();
      });
    }
    // Disconnect invalidates queued input immediately, unlike an explicit release.
    this.changeOwner(null);
    await this.enqueue(async () => {
      await Promise.all(this.handoff);
      await afterDrain?.();
    });
  }

  async close() {
    if (!this.closed) {
      this.closed = true;
      this.hold.clear();
      if (this.owner !== null) this.cancelRelease(this.owner);
      this.changeOwner(null);
    }
    await this.tail;
  }
}
