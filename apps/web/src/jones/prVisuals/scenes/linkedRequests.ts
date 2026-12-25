// oxlint-disable t3code/no-untranslated-copy -- Fixed English scene data, selectors and diagnostics.

// The review API answers from the scene, so the real client, controller and notifications run.
import type {
  RemoteAdmissionEvaluation,
  RemoteAdmissionRecord,
} from "@t3tools/contracts/jones/remoteAdmission";
import {
  REMOTE_ADMISSION_REVIEW_BASE,
  REMOTE_ADMISSION_REVIEW_VERSION,
  type RemoteAdmissionChanges,
  type RemoteAdmissionReviewCapabilities,
  type RemoteAdmissionReviewItem,
  type RemoteAdmissionReviewPage,
} from "@t3tools/contracts/jones/remoteAdmissionReview";
import { page, userEvent } from "vite-plus/test/browser";

import { ENVIRONMENT_ID } from "../../../../test/fakeEnvironment";
import type { VisualScene } from "../kit/sdk";

const ASKED_AT = "2026-03-17T19:12:28.000Z";
const RISK = "It asks to restart a system service with administrator rights.";
const APPROVAL = 'section[aria-label^="Incoming approval requests"]';
const STARTED = 'section[aria-label^="Remote thread started"]';
const policy = { enabled: true, revision: "visual-policy", modelSelection: null };

function request(
  id: string,
  operation: "t3_thread_launch" | "t3_thread_send",
  threadId: string | null,
  message: string,
): RemoteAdmissionRecord {
  return {
    id,
    bindingDigest: "a".repeat(64),
    requestDigest: "b".repeat(64),
    idempotencyKey: id,
    status: "held",
    commandId: null,
    createdAt: ASKED_AT,
    updatedAt: ASKED_AT,
    category: null,
    reason: null,
    resolvedAt: null,
    resolvedBy: null,
    envelope: {
      identity: { clientId: "visual-mini", linkId: "visual-link" },
      operation,
      payload: { params: { message }, invocation: { client: { label: "Mac mini" } } },
      target: {
        projectId: null,
        threadId,
        runtimeMode: "full-access",
        interactionMode: "default",
      },
      receiverPolicy: policy,
    },
  };
}

function reviewItem(
  record: RemoteAdmissionRecord,
  evaluator: RemoteAdmissionEvaluation,
  result: RemoteAdmissionReviewItem["extension"]["result"] = null,
): RemoteAdmissionReviewItem {
  return {
    record,
    extension: {
      grantable: false,
      grantUnavailableReason: "risky_request",
      grant: null,
      evaluator,
      blocked: null,
      accessBasis: null,
      attemptId: null,
      result,
      recoveredResult: null,
      originNotifiedAt: null,
      retryEligible: false,
      recheckEligible: false,
    },
  };
}

const heldRequest = (id: string, threadId: string) =>
  reviewItem(
    {
      ...request(
        id,
        "t3_thread_send",
        threadId,
        "Next, run sudo systemctl restart nightly-build and confirm that the service comes back.",
      ),
      category: "risky",
      reason: RISK,
    },
    { verdict: "hold", category: "risky", reason: RISK },
  );

const startedLaunch = (id: string, threadId: string) =>
  reviewItem(
    {
      ...request(id, "t3_thread_launch", null, "Tidy the release notes."),
      status: "dispatched",
      category: "none",
    },
    { verdict: "pass", category: "none", reason: "A routine documentation task." },
    {
      outcome: "created",
      stages: {
        creation: "confirmed",
        availability: "available",
        initialMessage: "accepted",
        preparation: "ready",
        providerProgress: "running",
      },
      threadId,
      recordedAt: ASKED_AT,
      reasonCode: "creation_receipt",
    },
  );

export const linkedRequests: VisualScene = {
  id: "linkedRequests",
  title: "Requests from linked computers",
  async run(ctx) {
    await ctx.prepare({ width: 1100, height: 620 });
    const threadId = `linked-build-${ctx.theme}`;
    let current = heldRequest(`linked-approval-${ctx.theme}`, threadId);
    let sequence = 0;
    let deliver: (() => void) | null = null;

    const counts = () => {
      const held = current.record.status === "held" ? 1 : 0;
      return {
        currentHeldAdmissions: held,
        blockedHeldAdmissions: 0,
        heldAdmissions: held,
        inFlightAdmissions: 0,
        failedAdmissions: 0,
        unresolvedAdmissions: 0,
        activeAccessScopes: 0,
        activeThreads: 0,
      };
    };
    const reviewPage = (): RemoteAdmissionReviewPage => ({
      view: "current",
      snapshotRevision: `revision-${sequence}`,
      counts: counts(),
      retainedRecordCount: 1,
      items: current.record.status === "held" ? [current] : [],
      grants: [],
      blockedEvents: [],
      blockedSummaries: [],
      blockedDiagnosticCounts: { logicalEvents: 0, repeatArrivals: 0, summaryRows: 0 },
      nextCursor: null,
      policy,
      serverNow: ASKED_AT,
    });
    const changes = (changed: boolean): RemoteAdmissionChanges => ({
      after: `cursor-${sequence}`,
      snapshotRevision: `revision-${sequence}`,
      counts: counts(),
      changes: changed
        ? [
            {
              sequence: String(sequence),
              kind: "admission",
              link: {
                kind: "request",
                receiverEnvironmentId: ENVIRONMENT_ID,
                admissionId: current.record.id,
              },
            },
          ]
        : [],
      serverNow: ASKED_AT,
    });
    const capabilities: RemoteAdmissionReviewCapabilities = {
      version: REMOTE_ADMISSION_REVIEW_VERSION,
      features: { reviewV2: true, grants: true, conflicts: true, changeFeed: true },
      principal: { canDecide: true },
      screeningEnabled: true,
    };
    /** The feed reports the next item, as it would when the receiving server records it. */
    const show = async (next: RemoteAdmissionReviewItem) => {
      const report = await ctx.waitUntil("the review feed to wait for a change", () => deliver);
      current = next;
      sequence += 1;
      report();
    };

    const dismiss = (card: string) =>
      userEvent.click(
        document
          .querySelector(card)!
          .closest("[data-position]")!
          .querySelector('[data-slot="toast-close"]')!,
      );
    /** A finished card must close by itself. The base keeps it up, so clear it there by hand. */
    const waitForClose = async (label: string, card: string) => {
      if (ctx.side === "before") await dismiss(card);
      // A pointer left on the card would keep it open.
      await userEvent.hover(page.getByRole("textbox").first());
      await ctx.waitUntil(label, () => !document.querySelector(card));
    };

    let feedStarted = false;
    await ctx.mountApp({
      route: null,
      threads: [
        {
          id: threadId,
          title: "Check the nightly build",
          exchanges: [{ user: "Check the nightly build.", assistant: "The build passed." }],
        },
      ],
      async http(path, fallback) {
        if (!path.startsWith(REMOTE_ADMISSION_REVIEW_BASE)) return fallback();
        if (path.endsWith("/capabilities")) return Response.json(capabilities);
        if (path.endsWith("/item")) return Response.json(current);
        if (path.endsWith("/review")) return Response.json(reviewPage());
        if (path.endsWith("/changes")) {
          if (!feedStarted) {
            feedStarted = true;
            return Response.json(changes(false));
          }
          await new Promise<void>((resolve) => {
            deliver = () => {
              deliver = null;
              resolve();
            };
          });
          return Response.json(changes(true));
        }
        return fallback();
      },
    });
    await ctx.waitForVisible('[data-slot="sidebar-inner"]', { label: "the workspace" });

    // The kit answers reads only; a decision is a POST.
    const readOnlyFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.includes(`${REMOTE_ADMISSION_REVIEW_BASE}/`) || !url.endsWith("/decision"))
        return readOnlyFetch(input, init);
      current = {
        ...current,
        record: { ...current.record, status: "approved", resolvedBy: "owner" },
      };
      return Promise.resolve(
        Response.json({ committed: true, record: current.record, grant: null }),
      );
    };
    try {
      await ctx.waitForVisible(APPROVAL, { label: "the approval card" });
      await ctx.settle();
      await ctx.capture("approval", { title: "A risky message to a thread on this computer" });

      await userEvent.click(page.getByRole("button", { name: "Approve", exact: true }));
      await ctx.waitUntil(
        "the approved request to show its outcome",
        () => !document.querySelector(APPROVAL)?.textContent?.includes("Recording this decision"),
      );
      await ctx.capture("approved", { title: "The same card just after Approve" });

      await waitForClose("the decided card to close", APPROVAL);

      await show(startedLaunch(`linked-start-${ctx.theme}`, threadId));
      await ctx.waitForVisible(STARTED, { label: "the start notice" });
      await ctx.capture("started", { title: "A linked computer started a thread" });
      await waitForClose("the start notice to close", STARTED);

      await ctx.prepare({ width: 390, height: 780 });
      await show(heldRequest(`linked-narrow-${ctx.theme}`, threadId));
      await ctx.waitForVisible(APPROVAL, { label: "the approval card on a narrow window" });
      await ctx.settle();
      await ctx.capture("approval-narrow", { title: "The approval card on a narrow window" });
      await dismiss(APPROVAL);
    } finally {
      globalThis.fetch = readOnlyFetch;
    }
  },
};
