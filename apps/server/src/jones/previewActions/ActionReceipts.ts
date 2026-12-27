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

interface TabReceipts {
  readonly owner: string;
  readonly entries: Map<string, Entry>;
}

interface Entry {
  readonly fingerprint: string;
  dispatched: boolean;
  receipt: PreviewActionReceipt;
}

export type ActionResponse<A> = { result: A } | { receipt: PreviewActionReceipt };

export interface ActionDispatch {
  readonly ledger: ActionReceipts;
  readonly offered: (request: PreviewAutomationRequest) => void;
}

export const unavailable = () =>
  new PreviewActionRefusal({
    code: "action_tab_unavailable",
    message: "Use a live tab opened in this agent session.",
  });

/** Lives with the server browser, across broker reconnects and page replacements. */
export class ActionReceipts {
  readonly #key = NodeCrypto.randomBytes(32);
  readonly #tabs = new Map<string, TabReceipts>();
  // The in-process host sees the very same request, even if its caller stopped waiting.
  readonly #requests = new WeakMap<PreviewAutomationRequest, Entry>();
  readonly #accessible: (threadId: string, tabId: string, agentSessionId: string) => boolean;

  constructor(accessible: (threadId: string, tabId: string, agentSessionId: string) => boolean) {
    this.#accessible = accessible;
  }

  close(threadId: string, tabId: string) {
    this.#tabs.delete(tabKey(threadId, tabId));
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
    if (tab?.owner !== this.#owner(target)) return unknown;
    return tab.entries.get(this.#digest(target.actionId))?.receipt ?? unknown;
  }

  run<A, E>(
    target: Target,
    operation: PreviewAutomationOperation,
    input: unknown,
    send: (dispatch: ActionDispatch) => Effect.Effect<A, E>,
  ) {
    return Effect.suspend<ActionResponse<A>, E | PreviewActionRefusal, never>(() => {
      if (!this.#accessible(target.threadId, target.tabId, target.agentSessionId))
        return Effect.fail(unavailable());
      const key = tabKey(target.threadId, target.tabId);
      const owner = this.#owner(target);
      const tab = this.#tabs.get(key) ?? { owner, entries: new Map<string, Entry>() };
      // A later agent can inherit the page. Refuse *every* identified call from it before
      // looking up the ID, or a conflict would reveal which actions the previous agent sent.
      if (tab.owner !== owner) return Effect.fail(unavailable());
      const id = this.#digest(target.actionId);
      const fingerprint = this.#digest([operation, input]);
      const previous = tab.entries.get(id);
      if (previous) {
        if (previous.fingerprint !== fingerprint)
          return Effect.fail(
            new PreviewActionRefusal({
              code: "action_id_conflict",
              message: "This actionId already identifies a different action.",
            }),
          );
        return Effect.succeed({ receipt: previous.receipt });
      }
      // Forgetting an ID while its tab is open would turn a retry into a new action.
      if (
        tab.entries.size >= MAX_IDS_PER_TAB ||
        (!this.#tabs.has(key) && this.#tabs.size >= MAX_TRACKED_TABS)
      )
        return Effect.fail(
          new PreviewActionRefusal({
            code: "action_receipts_full",
            message:
              "The action receipt limit was reached. No action was sent. Use a new tab for new actions.",
          }),
        );

      const entry: Entry = { fingerprint, dispatched: false, receipt: { state: "running" } };
      tab.entries.set(id, entry);
      this.#tabs.set(key, tab);
      return send({
        ledger: this,
        offered: (request) => {
          entry.dispatched = true;
          this.#requests.set(request, entry);
        },
      }).pipe(
        Effect.map((result) => ({ result })),
        Effect.ensuring(
          Effect.sync(() => {
            if (entry.receipt.state === "running")
              entry.receipt = entry.dispatched ? unknown : { state: "not_started" };
          }),
        ),
      );
    });
  }

  finish(
    request: PreviewAutomationRequest,
    outcome: Pick<PreviewAutomationResponse, "ok" | "error">,
  ) {
    const entry = this.#requests.get(request);
    if (!entry) return;
    this.#requests.delete(request);
    const code = outcome.error?._tag;
    entry.receipt = outcome.ok
      ? { state: "completed" }
      : !code || code === "PreviewAutomationTabNotFoundError"
        ? unknown
        : {
            state: "failed",
            errorCode: isActionError(code) ? code : "PreviewAutomationExecutionError",
          };
  }
}
