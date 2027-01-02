import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { ERROR_DESK_REPORT_MAX_LENGTH } from "@t3tools/contracts/jones/errorDesk";
import { useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { DialogWindow } from "~/components/DialogWindow";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { randomUUID } from "~/lib/utils";
import { useDebouncedValue } from "~/state/queries";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  errorDesk,
  errorReportDraftAtom,
  openErrorReport,
  refreshErrorDesk,
  type ErrorReportDraft,
} from "./errorDeskState";

const PREVIEW_DELAY_MS = 300;

/** Hosted once at the root, so the palette and a thread's error notice can both open it. */
export function ErrorReportDialogHost() {
  const draft = useAtomValue(errorReportDraftAtom);
  if (draft === null) return null;
  const close = () => openErrorReport(null);
  return (
    <DialogWindow onWindowClosed={close}>
      <ErrorReportDialog draft={draft} onClose={close} />
    </DialogWindow>
  );
}

export function ErrorReportDialog({
  draft,
  onClose,
}: {
  readonly draft: ErrorReportDraft;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const id = useId();
  const [text, setText] = useState(draft.text.slice(0, ERROR_DESK_REPORT_MAX_LENGTH));
  // One ID for this dialog, so pressing again after a lost answer records the error once.
  const [requestId] = useState(randomUUID);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const summary = text.trim();
  const settled = useDebouncedValue(summary, PREVIEW_DELAY_MS);
  const { environmentId, threadRef } = draft;
  const preview = useEnvironmentQuery(
    settled === "" ? null : errorDesk.preview({ environmentId, input: { summary: settled } }),
    useMessages(),
  );
  const change = useAtomCommand(errorDesk.change, { reportFailure: false });
  // Only the text on screen may be sent, so an edit waits for its own preview.
  const saved = summary !== "" && summary === settled ? preview.data?.preview : undefined;
  const send = async () => {
    if (busy || !saved) return;
    setBusy(true);
    setProblem(null);
    const result = await change({
      environmentId,
      input: {
        action: "report",
        requestId,
        summary,
        ...(threadRef === null ? {} : { threadId: threadRef.threadId }),
      },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const failure = squashAtomCommandFailure(result);
      setProblem(failure instanceof Error ? failure.message : gt`The request failed.`);
      return;
    }
    refreshErrorDesk(environmentId);
    toastManager.add({ type: "success", title: gt`Error reported` });
    onClose();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{gt`Report this error`}</DialogTitle>
          <DialogDescription>
            {gt`Adds the error to the Error Desk on this computer. It starts no work.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            <div className="grid gap-1.5">
              <label className="text-sm font-medium" htmlFor={`${id}-text`}>
                {gt`What went wrong?`}
              </label>
              <Textarea
                id={`${id}-text`}
                autoFocus
                rows={4}
                maxLength={ERROR_DESK_REPORT_MAX_LENGTH}
                value={text}
                disabled={busy}
                onChange={(event) => setText(event.target.value)}
              />
            </div>
            <div className="grid gap-1.5" aria-live="polite">
              <p className="text-sm font-medium">{gt`This exact text will be saved`}</p>
              <p
                data-error-report-preview
                className="min-h-10 rounded-md border bg-muted/40 px-3 py-2 text-sm whitespace-pre-wrap wrap-anywhere"
              >
                {saved ??
                  (summary === "" ? (
                    <span className="text-muted-foreground">{gt`Nothing yet.`}</span>
                  ) : preview.error !== null && summary === settled ? (
                    <span className="text-destructive-foreground">{preview.error}</span>
                  ) : (
                    <span className="text-muted-foreground">{gt`Checking…`}</span>
                  ))}
              </p>
              <p className="text-xs text-muted-foreground">
                {threadRef === null
                  ? gt`Links, file paths, addresses and long codes are removed. The time and app version are saved too.`
                  : gt`Links, file paths, addresses and long codes are removed. The time, app version and this thread's ID are saved too.`}
              </p>
            </div>
            {saved === "" ? (
              <p role="alert" className="text-sm">
                {gt`Nothing is left after private details are removed. Describe the error in other words.`}
              </p>
            ) : null}
            {problem === null ? null : (
              <p role="alert" className="text-sm text-destructive-foreground">
                {problem}
              </p>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {gt`Cancel`}
          </Button>
          <Button disabled={busy || !saved} onClick={() => void send()}>
            {busy ? gt`Saving…` : gt`Report error`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
