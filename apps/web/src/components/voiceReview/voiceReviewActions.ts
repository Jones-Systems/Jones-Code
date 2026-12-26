import type {
  ThreadRegistryAssociationPayload,
  ThreadRegistryMutationReceipt,
} from "@t3tools/contracts/threadRegistry";
import {
  acknowledgesVoiceReviewAction,
  type VoiceReviewAction,
  type VoiceReviewDraft,
  type VoiceReviewMutationPayload,
  type VoiceReviewMutationResult,
  type VoiceReviewSendOptions,
  type VoiceReviewSendReviewedPayload,
  type VoiceReviewSendReviewedResult,
} from "@t3tools/contracts/voiceReview";
import { msg } from "gt-react";
import { m } from "../../jones/i18n/messages";

export interface RegistryCorrectionTransport {
  correctAssociation(
    payload: ThreadRegistryAssociationPayload,
  ): Promise<ThreadRegistryMutationReceipt>;
}

export class RegistryCorrectionActions {
  busy = false;
  uncertain = false;
  error: string | null = null;
  constructor(private transport: RegistryCorrectionTransport) {}
  async correct(payload: ThreadRegistryAssociationPayload) {
    if (this.busy || this.uncertain || !payload.workstream_ref.startsWith("inferred:")) return null;
    this.busy = true;
    this.error = null;
    try {
      const receipt = await this.transport.correctAssociation(payload);
      if (
        receipt.request_id !== payload.request_id ||
        !("subject" in receipt.record) ||
        receipt.record.subject !== payload.subject ||
        receipt.record.workstream_ref !== payload.workstream_ref ||
        receipt.record.state !== payload.state ||
        receipt.record.revision <= payload.expected_revision
      )
        throw new Error("Unmatched correction receipt");
      return receipt;
    } catch (error) {
      // These failures prove the correction did not apply, so it is not unconfirmed.
      switch (errorTag(error)) {
        case "VoiceReviewNotDispatchedError":
          this.error = invalidPayload(error)
            ? m(
                msg(
                  "This correction could not be sent, so nothing changed. Refresh the workstreams and try again.",
                ),
              )
            : m(
                msg(
                  "The correction was not sent, so nothing changed. Check the connection and try again.",
                ),
              );
          return null;
        case "VoiceReviewConflictError":
          this.error = m(
            msg(
              "The workstream metadata changed first, so this correction was not applied. Refresh the workstreams and review the current metadata.",
            ),
          );
          return null;
        case "VoiceReviewForbiddenError":
          this.error = m(msg("This session cannot correct workstream metadata."));
          return null;
      }
      this.uncertain = true;
      this.error =
        "Correction is unconfirmed. Refresh the workstreams to review current metadata before another change.";
      return null;
    } finally {
      this.busy = false;
    }
  }
  reconciled() {
    this.uncertain = false;
    this.error = null;
  }
}

export interface VoiceReviewTransport {
  mutate(
    id: string,
    action: VoiceReviewAction,
    payload: VoiceReviewMutationPayload,
  ): Promise<VoiceReviewMutationResult>;
  get(id: string): Promise<VoiceReviewDraft>;
  sendOptions(id: string): Promise<VoiceReviewSendOptions | null>;
  sendReviewed(
    id: string,
    payload: VoiceReviewSendReviewedPayload,
  ): Promise<VoiceReviewSendReviewedResult>;
}

export type PendingSendOptions =
  | { readonly kind: "checking" | "failed" | "unsupported" }
  | { readonly kind: "available"; readonly options: VoiceReviewSendOptions };

export function reviewedSendBlocker(
  sendOptions: PendingSendOptions,
  workstreamId: string | null,
  availableWorkstreamIds: ReadonlySet<string>,
) {
  if (sendOptions.kind === "checking") return "Checking where this prompt can be sent…";
  if (sendOptions.kind === "failed") return "Could not check this prompt’s destinations.";
  if (workstreamId !== null) {
    if (sendOptions.kind !== "available" || !availableWorkstreamIds.has(workstreamId))
      return "The selected Workstream is unavailable on this source. Choose another option.";
    return null;
  }
  if (sendOptions.kind !== "available" || sendOptions.options.can_send_without_workstream)
    return null;
  return availableWorkstreamIds.size > 0
    ? "Choose a Workstream inbox to send this prompt."
    : "No receiving thread is available. Check the receiving thread or inbox configuration for this voice source.";
}

export function voiceReviewError(error: unknown): string {
  const tag = errorTag(error);
  switch (tag) {
    case "VoiceReviewNotConfiguredError":
      return "Voice review is not configured for this environment.";
    case "VoiceReviewForbiddenError":
      return "This session cannot review voice prompts.";
    case "VoiceReviewNotFoundError":
      return "Voice review is unavailable on this environment, or this prompt no longer exists.";
    case "VoiceReviewConflictError":
      return "This prompt changed. Your unsaved text is preserved; review its current state before acting again.";
    case "VoiceReviewNotDispatchedError":
      // A payload that failed local validation would fail again, so the connection is not the cause.
      return invalidPayload(error)
        ? m(
            msg(
              "This change could not be sent, so nothing changed. Reload the prompt and try again.",
            ),
          )
        : m(
            msg(
              "This action was not sent, so nothing changed. Check the connection and try again.",
            ),
          );
    default:
      return "The result is uncertain. Check the current prompt state before taking another action.";
  }
}

/** Describes a failed pending-list read; only an earlier successful read is still on screen. */
export function pendingReadError(error: unknown, loaded: boolean): string {
  return voiceReviewReadError(
    error,
    loaded
      ? m(msg("Pending prompts could not be refreshed. Showing the last read."))
      : m(msg("Pending prompts could not be read. Check again shortly.")),
  );
}

/**
 * Whether a failed pending-list read means actions cannot work: voice review is off, this session
 * may not review, or the routes are missing. A timeout or broker error leaves the last read usable.
 */
export function pendingReadBlocks(error: unknown): boolean {
  switch (errorTag(error)) {
    case "VoiceReviewNotConfiguredError":
    case "VoiceReviewForbiddenError":
    case "VoiceReviewNotFoundError":
      return true;
    default:
      return false;
  }
}

/** Describes a failed read, which changes nothing, so it never suggests an action may have applied. */
function voiceReviewReadError(
  error: unknown,
  fallback = m(msg("Pending prompts could not be refreshed. Showing the last read.")),
): string {
  switch (errorTag(error)) {
    case "VoiceReviewNotConfiguredError":
    case "VoiceReviewForbiddenError":
    case "VoiceReviewNotFoundError":
      return voiceReviewError(error);
    default:
      return fallback;
  }
}

/**
 * How long an unknown outcome stays unconfirmed while readback shows the same revision. It
 * outlasts the client's 25 s mutation timeout and the server bridge's 10 s pre-read plus 10 s
 * broker POST, so after it every request deadline has passed. An unchanged revision then means
 * no change was observed, not proof that the attempt never ran.
 */
export const UNCONFIRMED_SETTLE_MS = 30_000;

export const VOICE_REVIEW_TEXT_LIMIT = 100_000;

/** Confirmation for an action whose acknowledgement matched what was asked. */
export function actionOutcome(action: PendingReviewAction) {
  switch (action) {
    case "pause":
      return m(msg("Paused. It stays here until you resume or send."));
    case "play":
      return m(msg("Resumed. Its review time continues."));
    case "edit-save":
      return m(msg("Saved. The prompt stays paused."));
    case "edit-cancel":
      return m(msg("Local changes discarded."));
    case "send-now":
      return m(msg("Released. Delivery is not confirmed yet; Queued and Sent show its progress."));
    case "delete":
      return m(msg("Deleted before send. This prompt will not be delivered."));
  }
}

const GONE_ERROR = () =>
  m(
    msg(
      "This prompt no longer exists on the source. Nothing here can change it; copy any text you need, then discard it.",
    ),
  );

interface PendingComposition {
  readonly text: string;
  readonly instructions?: string;
}

interface LegacySave {
  readonly revision: number;
  readonly composition: PendingComposition;
  readonly text: string;
}

export type PendingReviewAction = Exclude<VoiceReviewAction, "edit-begin">;

const ended = new Set<VoiceReviewDraft["state"]>(["released", "deleted", "expired"]);
const checkingSendOptions: PendingSendOptions = { kind: "checking" };
const noWorkstreamIds: ReadonlySet<string> = new Set();

function errorTag(error: unknown) {
  return typeof error === "object" && error !== null && "_tag" in error ? error._tag : null;
}

/** A request that never left this client because its payload failed local validation. */
function invalidPayload(error: unknown) {
  return (
    errorTag(error) === "VoiceReviewNotDispatchedError" &&
    typeof error === "object" &&
    error !== null &&
    "reason" in error &&
    error.reason === "invalid-payload"
  );
}

function legacyPromptText({ text, instructions }: PendingComposition) {
  return instructions === undefined ? text : `${text}\n\nAdditional instructions:\n${instructions}`;
}

export function pendingCompositionError(composition: PendingComposition) {
  if (!composition.text.trim()) return "Enter prompt text to continue.";
  if (legacyPromptText(composition).length > VOICE_REVIEW_TEXT_LIMIT)
    return "Prompt text and instructions together exceed the length limit.";
  return null;
}

/** Convert a broker retention window to this tab's monotonic clock. */
export function draftTextDeadline(draft: VoiceReviewDraft, startedAt: number, listClock?: string) {
  const expires = Date.parse(draft.expires_at);
  const brokerNow = Math.max(
    Date.parse(draft.server_now),
    Date.parse(listClock ?? draft.server_now),
  );
  return Number.isFinite(expires) && Number.isFinite(brokerNow)
    ? startedAt + expires - brokerNow
    : -Infinity;
}

export class VoiceReviewActions {
  draft: VoiceReviewDraft;
  editHandle: string | null = null;
  busy = false;
  acquiringEdit = false;
  error: string | null = null;
  reviewRequired = false;
  observedAt = performance.now();
  workstreamId: string | null = null;
  sendOptions: PendingSendOptions = checkingSendOptions;
  /** Confirmation of the last successful action; cleared when another action starts. */
  outcome: string | null = null;
  /** Readback after the settle window found no such prompt; only a local discard remains. */
  gone = false;
  private sendOptionsRequest: object | null = null;
  private localText: string | null = null;
  private localInstructions: string | null = null;
  textDeadline: number;
  private savedComposition: LegacySave | null = null;
  private unconfirmedSave: LegacySave | null = null;
  private unconfirmedRevision: number | null = null;
  private unconfirmedSince: number | null = null;
  /** The latest automatic recheck claimed for the unconfirmed episode that began at `since`. */
  private autoRecheck: { readonly since: number; readonly stage: number } | null = null;
  /** Revision of a rejected attempt that left this session's edit lease in place. */
  private conflictRevision: number | null = null;
  private listeners = new Set<() => void>();

  constructor(
    draft: VoiceReviewDraft,
    private transport: VoiceReviewTransport,
    textDeadline = draftTextDeadline(draft, performance.now()),
  ) {
    this.draft = draft;
    this.textDeadline = textDeadline;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private get observedComposition(): PendingComposition {
    return this.savedComposition?.text === this.draft.text
      ? this.savedComposition.composition
      : { text: this.draft.text ?? "" };
  }

  get unsavedComposition() {
    return { text: this.localText, instructions: this.localInstructions };
  }

  get text() {
    return this.localText ?? this.observedComposition.text;
  }

  get instructions() {
    return this.localInstructions ?? this.observedComposition.instructions ?? "";
  }

  get composition(): PendingComposition {
    return this.compose(this.observedComposition);
  }

  private compose(observed: PendingComposition): PendingComposition {
    const text = this.localText ?? observed.text;
    const instructions = (this.localInstructions ?? observed.instructions ?? "").trim();
    return {
      text: text.trim() ? text : observed.text,
      ...(instructions ? { instructions } : {}),
    };
  }

  private captureIsRetained(capturedTextVisible: boolean) {
    return capturedTextVisible && this.draft.text !== null && performance.now() < this.textDeadline;
  }

  get hasChanges() {
    return this.localText !== null || this.localInstructions !== null || this.workstreamId !== null;
  }

  get needsSave() {
    return legacyPromptText(this.composition) !== (this.draft.text ?? "");
  }

  get uncertain() {
    return this.unconfirmedRevision !== null;
  }

  get hasLocalWork() {
    return (
      this.hasChanges ||
      this.editHandle !== null ||
      this.busy ||
      this.uncertain ||
      this.reviewRequired
    );
  }

  private notify() {
    this.listeners.forEach((listener) => listener());
  }

  private adopt(draft: VoiceReviewDraft, textDeadline: number) {
    // An older or repeated broker sample cannot give this draft a new retention window.
    this.textDeadline =
      draft.expires_at === this.draft.expires_at &&
      Date.parse(draft.server_now) <= Date.parse(this.draft.server_now)
        ? Math.min(this.textDeadline, textDeadline)
        : textDeadline;
    this.draft = draft;
    this.observedAt = performance.now();
  }

  receive(draft: VoiceReviewDraft, textDeadline = draftTextDeadline(draft, performance.now())) {
    if (
      draft.id !== this.draft.id ||
      draft.source_id !== this.draft.source_id ||
      draft.revision < this.draft.revision
    )
      return false;
    // Any accepted observation shows the prompt exists, so an earlier "gone" no longer holds.
    if (this.gone) {
      this.gone = false;
      this.error = null;
    }
    // A revision past the one an unknown outcome was attempted at shows the prompt moved on,
    // so the outcome is settled by this observation, whichever path delivered it.
    const settles = this.unconfirmedRevision !== null && draft.revision > this.unconfirmedRevision;
    const save = this.unconfirmedSave;
    const ownSave =
      settles &&
      save !== null &&
      draft.revision > save.revision &&
      draft.state === "paused" &&
      draft.text === save.text;
    const lostEdit =
      this.editHandle !== null &&
      (draft.revision !== this.draft.revision || draft.state !== "editing");
    const changedText = this.hasChanges && draft.text !== this.draft.text && !ownSave;
    if (settles) {
      if (ownSave) {
        this.recordSave(save);
        this.clearFields();
      }
      this.clearUnconfirmed();
      if (lostEdit) this.editHandle = null;
      // Text that changed under local edits still needs review; an ended prompt does not.
      this.reviewRequired = changedText && !ended.has(draft.state);
      this.error = this.reviewRequired
        ? voiceReviewError({ _tag: "VoiceReviewConflictError" })
        : null;
    } else if (lostEdit || changedText) {
      this.editHandle = null;
      this.reviewRequired = true;
      if (!this.uncertain) this.error = voiceReviewError({ _tag: "VoiceReviewConflictError" });
    }
    if (draft.revision !== this.draft.revision) this.conflictRevision = null;
    this.adopt(draft, textDeadline);
    this.notify();
    return true;
  }

  async checkSendOptions() {
    const request = {};
    this.sendOptionsRequest = request;
    this.sendOptions = checkingSendOptions;
    this.notify();
    try {
      const options = await this.transport.sendOptions(this.draft.id);
      if (this.sendOptionsRequest !== request) return;
      this.sendOptions =
        options === null ? { kind: "unsupported" } : { kind: "available", options };
    } catch {
      if (this.sendOptionsRequest !== request) return;
      this.sendOptions = { kind: "failed" };
    }
    this.sendOptionsRequest = null;
    this.notify();
  }

  invalidateSendOptions() {
    this.sendOptionsRequest = null;
    if (this.sendOptions === checkingSendOptions) return;
    this.sendOptions = checkingSendOptions;
    this.notify();
  }

  setText(text: string, capturedTextVisible = true) {
    if (!this.canType) return;
    const observed = this.captureIsRetained(capturedTextVisible)
      ? this.observedComposition.text
      : "";
    this.localText = text === observed ? null : text;
    this.onInput();
  }

  setInstructions(instructions: string, capturedTextVisible = true) {
    if (!this.canType) return;
    const observed = this.captureIsRetained(capturedTextVisible)
      ? (this.observedComposition.instructions ?? "")
      : "";
    this.localInstructions = instructions.trim() === observed ? null : instructions;
    this.onInput();
  }

  setWorkstream(workstreamId: string | null) {
    if (!this.canType || workstreamId === this.workstreamId) return;
    if (
      workstreamId !== null &&
      (this.sendOptions.kind !== "available" ||
        !this.sendOptions.options.workstream_ids.includes(workstreamId))
    )
      return;
    this.workstreamId = workstreamId;
    this.onInput();
  }

  get canType() {
    return (
      !ended.has(this.draft.state) &&
      !this.gone &&
      !this.uncertain &&
      (!this.busy || this.acquiringEdit)
    );
  }

  /**
   * Claims this unknown outcome's automatic recheck: one when the prompt leaves the Pending list
   * and one once the settle window has passed. The caller runs `reconcile()`; nothing repeats.
   */
  claimAutoRecheck(listed: boolean) {
    const since = this.unconfirmedSince;
    if (this.busy || since === null) return false;
    const stage = performance.now() - since >= UNCONFIRMED_SETTLE_MS ? 2 : listed ? 0 : 1;
    const claimed = this.autoRecheck?.since === since ? this.autoRecheck.stage : 0;
    if (stage <= claimed) return false;
    this.autoRecheck = { since, stage };
    return true;
  }

  private onInput() {
    this.notify();
    // Focus and empty fields leave the default release countdown running.
    if (
      (this.needsSave || this.workstreamId !== null) &&
      !this.busy &&
      !this.reviewRequired &&
      this.draft.state !== "editing"
    ) {
      this.acquiringEdit = true;
      void this.perform(async () => {
        try {
          await this.beginEdit();
        } finally {
          this.acquiringEdit = false;
        }
      });
    }
  }

  private async mutate(
    action: VoiceReviewAction,
    payload: VoiceReviewMutationPayload = { expected_revision: this.draft.revision },
  ) {
    const { text } = this.draft;
    return this.commitMutation(
      payload.expected_revision,
      () => this.transport.mutate(this.draft.id, action, payload),
      (result) =>
        acknowledgesVoiceReviewAction(action, payload.expected_revision, result) &&
        (action !== "edit-begin" || result.draft.text === text) &&
        (action !== "edit-save" || ("text" in payload && result.draft.text === payload.text)),
    );
  }

  private async commitMutation(
    revision: number,
    run: () => Promise<VoiceReviewMutationResult>,
    accepts: (result: VoiceReviewMutationResult) => boolean,
  ) {
    const { id, source_id } = this.draft;
    const startedAt = performance.now();
    try {
      const result = await run();
      if (
        result.draft.id !== id ||
        result.draft.source_id !== source_id ||
        result.draft.revision <= revision ||
        !accepts(result)
      ) {
        throw new Error("Unmatched voice review acknowledgement");
      }
      if (result.draft.revision < this.draft.revision) {
        throw Object.assign(new Error("Voice review acknowledgement was superseded"), {
          _tag: "VoiceReviewConflictError",
        });
      }
      this.adopt(result.draft, draftTextDeadline(result.draft, startedAt));
      this.editHandle = result.edit_handle;
      this.conflictRevision = null;
      this.reviewRequired = false;
      this.error = null;
      return result;
    } catch (error) {
      const tag = errorTag(error);
      // Nothing reached the server, so the draft, lease and local work are unchanged.
      if (tag === "VoiceReviewNotDispatchedError") throw error;
      this.reviewRequired = tag === "VoiceReviewConflictError";
      if (this.reviewRequired) {
        // A rejection does not end this session's lease; receive() drops it when readback moves.
        // A second rejection at the same revision drops it too, so Pause is offered again.
        if (this.conflictRevision === revision) {
          this.editHandle = null;
          this.conflictRevision = null;
        } else {
          this.conflictRevision = revision;
        }
      }
      if (
        !this.reviewRequired &&
        tag !== "VoiceReviewForbiddenError" &&
        tag !== "VoiceReviewNotConfiguredError" &&
        tag !== "VoiceReviewNotFoundError"
      ) {
        this.markUnconfirmed(revision);
      }
      throw error;
    }
  }

  private markUnconfirmed(revision: number) {
    this.unconfirmedRevision = revision;
    this.unconfirmedSince = performance.now();
  }

  private clearUnconfirmed() {
    this.unconfirmedSave = null;
    this.unconfirmedRevision = null;
    this.unconfirmedSince = null;
  }

  private async beginEdit() {
    await this.mutate("edit-begin");
  }

  private clearFields() {
    this.localText = null;
    this.localInstructions = null;
  }

  private discardComposition() {
    this.clearFields();
    this.workstreamId = null;
  }

  private recordSave(save: LegacySave) {
    this.savedComposition = save;
    this.unconfirmedSave = null;
  }

  private async save(capturedTextVisible: () => boolean) {
    if (this.editHandle === null) await this.beginEdit();
    // Acquiring the lease can outlast the capture's retention window.
    const composition = this.captureIsRetained(capturedTextVisible())
      ? this.composition
      : this.compose({ text: "" });
    const error = pendingCompositionError(composition);
    if (error) {
      this.error = error;
      return null;
    }
    const save = {
      revision: this.draft.revision,
      composition,
      text: legacyPromptText(composition),
    };
    const { draft } = await this.mutate("edit-save", {
      expected_revision: save.revision,
      text: save.text,
      edit_handle: this.editHandle!,
    }).catch((error: unknown) => {
      if (this.uncertain) this.unconfirmedSave = save;
      throw error;
    });
    this.recordSave(save);
    return draft.revision;
  }

  async act(
    action: PendingReviewAction,
    availableWorkstreamIds = noWorkstreamIds,
    capturedTextVisible = () => true,
  ) {
    if (this.busy) return;
    if (action === "edit-cancel" && this.editHandle === null) {
      // Sends nothing, so it stays available while an outcome is unknown or the prompt is gone.
      this.discardComposition();
      if (ended.has(this.draft.state) || this.gone) {
        this.reviewRequired = false;
        this.error = null;
      }
      this.outcome = actionOutcome("edit-cancel");
      this.notify();
      return;
    }
    if (this.uncertain || this.gone) return;
    if (action === "edit-cancel") {
      await this.perform(
        async () => {
          await this.mutate("edit-cancel", {
            expected_revision: this.draft.revision,
            edit_handle: this.editHandle!,
          });
          this.discardComposition();
        },
        voiceReviewError,
        () => actionOutcome("edit-cancel"),
      );
      return;
    }
    if (ended.has(this.draft.state) || this.reviewRequired) return;
    const editing = this.draft.state === "editing";
    if (action === "play" && (editing || this.needsSave || this.workstreamId !== null)) return;
    if (action === "edit-save" || action === "send-now") {
      const retained = this.captureIsRetained(capturedTextVisible());
      const composition = retained ? this.composition : this.compose({ text: "" });
      if ((editing && this.editHandle === null) || pendingCompositionError(composition)) return;
      if (action === "send-now") {
        const { sendOptions, workstreamId } = this;
        if (reviewedSendBlocker(sendOptions, workstreamId, availableWorkstreamIds)) return;
        if (sendOptions.kind === "available") {
          if (workstreamId !== null && !sendOptions.options.workstream_ids.includes(workstreamId))
            return;
          await this.sendReviewed(composition, workstreamId, retained);
          return;
        }
      }
      await this.perform(
        async () => {
          const needsSave = legacyPromptText(composition) !== (this.draft.text ?? "");
          if (this.editHandle !== null || needsSave) {
            const revision = await this.save(capturedTextVisible);
            if (revision === null) return;
            if (action === "send-now")
              await this.mutate("send-now", { expected_revision: revision });
          } else if (action === "send-now") {
            await this.mutate("send-now");
          }
          this.clearFields();
        },
        voiceReviewError,
        () => (this.error === null ? actionOutcome(action) : null),
        action,
      );
      return;
    }
    await this.perform(
      async () => {
        await this.mutate(action);
        if (action === "delete" && this.draft.state === "deleted") this.discardComposition();
      },
      voiceReviewError,
      () => (action !== "delete" || this.draft.state === "deleted" ? actionOutcome(action) : null),
    );
  }

  private async sendReviewed(
    composition: PendingComposition,
    workstreamId: string | null,
    retained: boolean,
  ) {
    const { id, revision, text } = this.draft;
    const payload: VoiceReviewSendReviewedPayload = {
      expected_revision: revision,
      workstream_id: workstreamId,
      ...(!retained || composition.text !== text ? { text: composition.text } : {}),
      ...(composition.instructions ? { additional_instructions: composition.instructions } : {}),
      ...(this.editHandle === null ? {} : { edit_handle: this.editHandle }),
    };
    let rejected = false;
    await this.perform(
      async () => {
        await this.commitMutation(
          revision,
          () => this.transport.sendReviewed(id, payload),
          (result) =>
            result.edit_handle === null &&
            result.draft.revision > revision &&
            result.draft.state === "released" &&
            !!result.draft.command_id,
        ).catch((error: unknown) => {
          rejected = errorTag(error) === "VoiceReviewConflictError";
          throw error;
        });
        this.discardComposition();
      },
      (error) =>
        errorTag(error) === "VoiceReviewConflictError"
          ? "The prompt or its destination changed. Check the current state and available destinations before sending again."
          : voiceReviewError(error),
      () => actionOutcome("send-now"),
    );
    // The rejection may come from a destination that is no longer available.
    if (rejected) void this.checkSendOptions();
  }

  private async perform(
    run: () => Promise<void>,
    describeError = voiceReviewError,
    describeOutcome: () => string | null = () => null,
    /** The save-carrying action this runs, so a readback that settles its save can say so. */
    savingAction: "edit-save" | "send-now" | null = null,
  ) {
    this.busy = true;
    this.error = null;
    this.outcome = null;
    this.notify();
    try {
      await run();
      this.outcome = describeOutcome();
    } catch (error) {
      const wasUncertain = this.uncertain;
      const savedBefore = this.savedComposition;
      // Read the same draft after an unsuccessful mutation without replaying the attempt.
      try {
        const startedAt = performance.now();
        const draft = await this.transport.get(this.draft.id);
        this.receive(draft, draftTextDeadline(draft, startedAt));
      } catch {
        // Retain the last acknowledged state when readback is unavailable.
      }
      const settled = wasUncertain && !this.uncertain && this.error === null;
      // receive() records a save only when the readback carries this session's saved text.
      const ownSave =
        settled &&
        savingAction !== null &&
        this.savedComposition !== savedBefore &&
        !ended.has(this.draft.state);
      if (ownSave && savingAction === "edit-save") {
        this.error = null;
        this.outcome = actionOutcome("edit-save");
      } else if (ownSave) {
        // The save's reply was lost, so the send that follows it never ran.
        this.error = m(
          msg(
            "Your changes were saved, but the prompt was not sent. Review its current state before sending again.",
          ),
        );
      } else {
        // A readback past the attempted revision settles the outcome; it does not say whose.
        this.error = settled
          ? m(
              msg(
                "The prompt changed after this action. Review its current state before acting again.",
              ),
            )
          : describeError(error);
      }
    } finally {
      this.busy = false;
      this.notify();
    }
  }

  async reconcile(explicit = true) {
    if (this.busy) return;
    const before = this.draft;
    const reviewingKnownConflict = explicit && this.reviewRequired && !this.uncertain;
    this.busy = true;
    this.notify();
    try {
      const startedAt = performance.now();
      const observation = await this.transport.get(this.draft.id);
      if (!this.receive(observation, draftTextDeadline(observation, startedAt))) return;
      if (this.unconfirmedRevision !== null && observation.revision <= this.unconfirmedRevision) {
        // A missing timestamp never opens the window early.
        const since = this.unconfirmedSince;
        if (since === null || performance.now() - since < UNCONFIRMED_SETTLE_MS) {
          this.error = m(
            msg("Still unconfirmed. The prompt has not changed; check again shortly."),
          );
          return;
        }
        // Every request deadline has passed and no change was observed, so settle as not
        // applied. This is not proof the attempt never ran; a retry stays revision-guarded.
        // Local work and any lease stay; another attempt needs an explicit action.
        this.clearUnconfirmed();
        this.error = this.reviewRequired
          ? voiceReviewError({ _tag: "VoiceReviewConflictError" })
          : m(
              msg(
                "No change was observed after every request deadline passed. Your text is preserved; review the prompt and try again.",
              ),
            );
        return;
      }
      // receive() owns readback-detected conflicts. An explicit check can acknowledge a gate
      // only if it returns the state the person already saw before asking for that check.
      if (
        reviewingKnownConflict &&
        observation.revision === before.revision &&
        observation.state === before.state &&
        observation.text === before.text
      ) {
        this.reviewRequired = false;
      }
      if (!this.reviewRequired) this.error = null;
    } catch (error) {
      const since = this.unconfirmedSince;
      if (
        errorTag(error) === "VoiceReviewNotFoundError" &&
        since !== null &&
        performance.now() - since >= UNCONFIRMED_SETTLE_MS
      ) {
        // Every request deadline has passed and the prompt is gone; no action can apply to it.
        this.gone = true;
        this.editHandle = null;
        this.clearUnconfirmed();
        this.reviewRequired = false;
        this.error = GONE_ERROR();
        return;
      }
      this.error = voiceReviewReadError(
        error,
        m(msg("The current state could not be read. Showing the last read; check again shortly.")),
      );
    } finally {
      this.busy = false;
      this.notify();
    }
  }
}

export function remainingSeconds(draft: VoiceReviewDraft, elapsedMs: number) {
  if (draft.remaining_ms === null) return null;
  return Math.ceil(
    Math.max(0, draft.remaining_ms - (draft.state === "held" ? elapsedMs : 0)) / 1000,
  );
}
