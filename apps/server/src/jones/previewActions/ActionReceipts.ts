// oxlint-disable-next-line effecttsgo/node-builtin-import -- Keyed fingerprints keep even short form values out of the ledger.
import * as NodeCrypto from "node:crypto";
import {
  PreviewActionErrorCode,
  PreviewActionRefusal,
  type PreviewActionReceipt,
  type PreviewActionLookup,
} from "@t3tools/contracts/jones/previewActions";
import type {
  PreviewAutomationOperation,
  PreviewAutomationRequest,
  PreviewAutomationResponse,
} from "@t3tools/contracts/previewAutomation";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const MAX_IDS_PER_TAB = 1024;
const MAX_TRACKED_TABS = 64;
const isActionError = Schema.is(PreviewActionErrorCode);
const tabKey = (threadId: string, tabId: string) => stableStringify([threadId, tabId]);
const unknown: PreviewActionReceipt = { state: "unknown" };

interface Target extends PreviewActionLookup {
  readonly threadId: string;
  readonly agentSessionId: string;
  readonly providerInstanceId: string;
}

type Accessible = (
  threadId: string,
  tabId: string,
  agentSessionId: string,
  predecessor?: string,
) => boolean;
type Predecessor = (target: Target) => Effect.Effect<string | undefined>;

interface Entry {
  readonly owner: string;
  readonly fingerprint: string;
  phase: "reserved" | "offered" | "executing" | "unconfirmed";
  receipt: PreviewActionReceipt;
  interrupted?: boolean;
}

export type ActionResponse<A> = { result: A } | { receipt: PreviewActionReceipt };

export interface ActionDispatch {
  readonly ledger: ActionReceipts;
  readonly offered: (request: PreviewAutomationRequest) => void;
}

export const unavailable = () =>
  new PreviewActionRefusal({
    code: "action_tab_unavailable",
    message: "Use a live tab available to this agent session.",
  });

/** Lives with the server browser, across broker reconnects and page replacements. */
export class ActionReceipts {
  readonly #key = NodeCrypto.randomBytes(32);
  readonly #tabs = new Map<string, Map<string, Entry>>();
  // The in-process host sees the very same request, even if its caller stopped waiting.
  readonly #requests = new WeakMap<PreviewAutomationRequest, Entry>();
  readonly #accessible: Accessible;
  readonly #predecessor: Predecessor;

  constructor(accessible: Accessible, predecessor: Predecessor = () => Effect.undefined) {
    this.#accessible = accessible;
    this.#predecessor = predecessor;
  }

  close(threadId: string, tabId: string) {
    this.#tabs.delete(tabKey(threadId, tabId));
  }

  /** Do not expose pending work again on release, even before the privacy guard unwinds.
   * A caller that stopped waiting can also have an unknown receipt with a late reply due. */
  interruptForSignIn(threadId: string, tabId: string) {
    const tab = this.#tabs.get(tabKey(threadId, tabId));
    if (!tab) return;
    for (const entry of tab.values()) {
      if (entry.receipt.state !== "running" && entry.receipt.state !== "unknown") continue;
      entry.interrupted = true;
      entry.receipt = unknown;
    }
  }

  #digest(value: unknown) {
    return NodeCrypto.createHmac("sha256", this.#key).update(stableStringify(value)).digest("hex");
  }

  #owner(target: Target) {
    return this.#digest([target.agentSessionId, target.providerInstanceId]);
  }

  read(target: Target): PreviewActionReceipt {
    if (!this.#accessible(target.threadId, target.tabId, target.agentSessionId)) return unknown;
    const tab = this.#tabs.get(tabKey(target.threadId, target.tabId));
    const entry = tab?.get(this.#digest(target.actionId));
    return entry?.owner === this.#owner(target) ? entry.receipt : unknown;
  }

  run<A, E>(
    target: Target,
    operation: PreviewAutomationOperation,
    input: unknown,
    send: (dispatch: ActionDispatch) => Effect.Effect<A, E>,
  ) {
    // Credential checks may suspend. Only inspect the ledger once they finish, and
    // recheck live access, deduplicate and reserve in one synchronous step. The
    // browser's normal dispatch path owns any actual handoff.
    return Effect.flatMap(
      Effect.suspend(() => this.#predecessor(target)),
      (predecessor) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.suspend<ActionResponse<A>, E | PreviewActionRefusal, never>(() => {
            if (
              !this.#accessible(target.threadId, target.tabId, target.agentSessionId, predecessor)
            )
              return Effect.fail(unavailable());
            const key = tabKey(target.threadId, target.tabId);
            const owner = this.#owner(target);
            const tab = this.#tabs.get(key) ?? new Map<string, Entry>();
            // An eligible successor can use fresh IDs. Old IDs remain reserved across sessions.
            const id = this.#digest(target.actionId);
            const fingerprint = this.#digest([operation, input]);
            const previous = tab.get(id);
            if (previous) {
              if (previous.owner !== owner || previous.fingerprint !== fingerprint)
                return Effect.fail(
                  new PreviewActionRefusal({
                    code: "action_id_conflict",
                    message: "This actionId is already in use.",
                  }),
                );
              return Effect.succeed({ receipt: previous.receipt });
            }
            // Forgetting an ID while its tab is open would turn a retry into a new action.
            if (
              tab.size >= MAX_IDS_PER_TAB ||
              (!this.#tabs.has(key) && this.#tabs.size >= MAX_TRACKED_TABS)
            )
              return Effect.fail(
                new PreviewActionRefusal({
                  code: "action_receipts_full",
                  message:
                    "The action receipt limit was reached. No action was sent. Use a new tab for new actions.",
                }),
              );

            // Cancellation can land at any Effect boundary. Mask reservation until the cleanup
            // is installed, then restore interruptibility for dispatch and the entire wait.
            const entry: Entry = {
              owner,
              fingerprint,
              phase: "reserved",
              receipt: { state: "running" },
            };
            tab.set(id, entry);
            this.#tabs.set(key, tab);
            return restore(
              Effect.suspend(() =>
                send({
                  ledger: this,
                  offered: (request) => {
                    entry.phase = "offered";
                    this.#requests.set(request, entry);
                  },
                }),
              ),
            ).pipe(
              Effect.map((result) => ({ result })),
              Effect.ensuring(
                Effect.sync(() => {
                  if (entry.receipt.state === "running")
                    entry.receipt = entry.phase === "reserved" ? { state: "not_started" } : unknown;
                }),
              ),
            );
          }),
        ),
    );
  }

  begin(request: PreviewAutomationRequest) {
    const entry = this.#requests.get(request);
    if (entry) entry.phase = "executing";
  }

  unconfirmed(request: PreviewAutomationRequest) {
    const entry = this.#requests.get(request);
    if (entry) entry.phase = "unconfirmed";
  }

  finish(
    request: PreviewAutomationRequest,
    outcome: Pick<PreviewAutomationResponse, "ok" | "error">,
  ) {
    const entry = this.#requests.get(request);
    if (!entry) return;
    this.#requests.delete(request);
    if (entry.interrupted) return;
    if (outcome.ok) {
      entry.receipt = entry.phase === "executing" ? { state: "completed" } : unknown;
      return;
    }
    // Once execution starts even a timeout, interruption or thrown script may follow
    // a page change. The host rejects stale references before touching the page.
    const error = outcome.error;
    const stale =
      error?._tag === "PreviewAutomationInvalidSelectorError" &&
      typeof error.detail === "object" &&
      error.detail !== null &&
      "staleRef" in error.detail &&
      error.detail.staleRef === true;
    entry.receipt = unknown;
    if (stale) entry.receipt = { state: "failed", errorCode: "staleRef" };
    else if (entry.phase === "offered") {
      switch (error?._tag) {
        case "PreviewAutomationControlInterruptedError": {
          const reason = error.detail ?? "interrupted";
          if (isActionError(reason)) entry.receipt = { state: "failed", errorCode: reason };
          break;
        }
        case "PreviewAutomationTimeoutError":
          entry.receipt = { state: "failed", errorCode: "timeout" };
          break;
        case "PreviewAutomationExecutionError":
          entry.receipt = { state: "failed", errorCode: "executionError" };
          break;
      }
    }
  }
}
