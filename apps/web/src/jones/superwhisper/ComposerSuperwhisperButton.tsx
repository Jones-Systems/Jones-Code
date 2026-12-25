import { useRouter } from "@tanstack/react-router";
import type {
  SuperwhisperArmState,
  SuperwhisperTarget,
} from "@t3tools/contracts/jones/superwhisper";
import { msg, useMessages } from "gt-react";
import { AudioLinesIcon } from "lucide-react";
import { useId, type PointerEvent } from "react";
import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import type { MessageResolver } from "../../i18n/messages";
import { toggleSuperwhisperTarget } from "./armSuperwhisperTarget";
import { superwhisperArmLabel } from "./superwhisperPresentation";
import { useSuperwhisperCaptureForTarget, useSuperwhisperSupported } from "./superwhisperStore";

const keepFocus = (event: PointerEvent) => event.preventDefault();

function captureLabel(
  phase: SuperwhisperArmState | "starting" | "cancelling" | undefined,
  resolve: MessageResolver,
) {
  switch (phase) {
    case "starting":
      return resolve(msg("Starting Superwhisper capture. Click to cancel."));
    case "armed":
      return resolve(msg("Waiting for Superwhisper recording. Click to cancel."));
    case "bound":
      return resolve(msg("Superwhisper is recording. Click to cancel."));
    case "stabilizing":
      return resolve(msg("The recording has ended. Its transcript will be sent here."));
    case "delivering":
      return resolve(msg("Sending Superwhisper recording"));
    case "cancelling":
      return resolve(msg("Cancelling Superwhisper capture"));
    default:
      return resolve(msg("Consume Superwhisper recording"));
  }
}

export function ComposerSuperwhisperButton({
  target,
  compact = false,
  disabled = false,
  onlyDuringCapture = false,
}: {
  target: SuperwhisperTarget;
  compact?: boolean;
  disabled?: boolean;
  /** Shows a capture's progress where there is no room for the idle button. */
  onlyDuringCapture?: boolean;
}) {
  const supported = useSuperwhisperSupported();
  if (!supported) return null;
  return (
    <SupportedComposerSuperwhisperButton
      target={target}
      compact={compact}
      disabled={disabled}
      onlyDuringCapture={onlyDuringCapture}
    />
  );
}

function SupportedComposerSuperwhisperButton({
  target,
  compact,
  disabled,
  onlyDuringCapture,
}: {
  target: SuperwhisperTarget;
  compact: boolean;
  disabled: boolean;
  onlyDuringCapture: boolean;
}) {
  const router = useRouter();
  const { arm, pending } = useSuperwhisperCaptureForTarget(target);
  const resolve = useMessages();
  const reasonId = useId();

  const cancelling =
    arm?.state !== "delivering" && (pending === "cancel-requested" || pending === "cancelling");
  const finishing = arm?.state === "stabilizing" || arm?.state === "delivering";
  const starting = !arm && pending === "starting";
  const status = cancelling
    ? resolve(msg("Cancelling…"))
    : starting
      ? resolve(msg("Starting…"))
      : superwhisperArmLabel(arm, resolve);
  const label = captureLabel(
    cancelling ? "cancelling" : starting ? "starting" : arm?.state,
    resolve,
  );
  const reason =
    finishing || cancelling
      ? label
      : disabled && !status
        ? resolve(msg("Superwhisper needs a composer ready for a new message."))
        : null;

  if (onlyDuringCapture && !status) return null;
  return (
    <SharedTooltipTrigger
      label={reason ?? label}
      render={
        <span
          className="inline-flex shrink-0 rounded-full focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          tabIndex={reason ? 0 : undefined}
          aria-label={reason ? label : undefined}
          aria-disabled={reason ? true : undefined}
          aria-describedby={reason ? reasonId : undefined}
          role={reason ? "group" : undefined}
        >
          <Button
            type="button"
            size={status ? (compact ? "xs" : "sm-pill") : compact ? "icon-xs" : "icon-sm"}
            variant={status ? "destructive" : "ghost"}
            aria-label={label}
            aria-pressed={status !== null}
            aria-describedby={reason ? reasonId : undefined}
            disabled={reason !== null}
            onPointerDown={keepFocus}
            onClick={() => toggleSuperwhisperTarget(target, router)}
          >
            {status ? (
              <>
                {!reason && <span aria-hidden className="size-2 rounded-xs bg-current" />}
                {status}
              </>
            ) : (
              <AudioLinesIcon />
            )}
          </Button>
          {reason && (
            <span className="sr-only" id={reasonId}>
              {reason}
            </span>
          )}
        </span>
      }
    />
  );
}
