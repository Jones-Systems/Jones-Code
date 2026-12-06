import { useRouter } from "@tanstack/react-router";
import type { SuperwhisperTarget } from "@t3tools/contracts";
import { msg, useMessages } from "gt-react";
import { AudioLinesIcon } from "lucide-react";
import { useState, type PointerEvent } from "react";
import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { cn } from "../../lib/utils";
import { armSuperwhisperTarget, cancelSuperwhisperArm } from "./armSuperwhisperTarget";
import { superwhisperArmLabel } from "./superwhisperPresentation";
import { useSuperwhisperArmForTarget, useSuperwhisperSupported } from "./superwhisperStore";

const keepFocus = (event: PointerEvent) => event.preventDefault();

export function ComposerSuperwhisperButton({
  target,
  compact = false,
  disabled = false,
}: {
  target: SuperwhisperTarget;
  compact?: boolean;
  disabled?: boolean;
}) {
  const router = useRouter();
  const supported = useSuperwhisperSupported();
  const arm = useSuperwhisperArmForTarget(target);
  const resolve = useMessages();
  const [busy, setBusy] = useState(false);
  if (!supported) return null;

  const state = arm?.state;
  const status = superwhisperArmLabel(arm, resolve);
  const waiting = state === "armed";
  const sending = state === "delivering";
  const label = waiting
    ? resolve(msg("Waiting for Superwhisper recording — click to cancel"))
    : state === "bound"
      ? resolve(msg("Superwhisper is recording — click to cancel"))
      : state === "stabilizing"
        ? resolve(msg("Superwhisper is post-processing — click to cancel"))
        : sending
          ? resolve(msg("Sending Superwhisper recording"))
          : resolve(msg("Consume Superwhisper recording"));

  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <Button
          type="button"
          size={status ? (compact ? "xs" : "sm-pill") : compact ? "icon-xs" : "icon-sm"}
          variant={status ? "outline" : "ghost"}
          className="shrink-0"
          aria-label={label}
          disabled={busy || sending || (!arm && disabled)}
          onPointerDown={keepFocus}
          onClick={() => {
            setBusy(true);
            void (
              arm ? cancelSuperwhisperArm(arm.armId) : armSuperwhisperTarget(target, router)
            ).finally(() => setBusy(false));
          }}
        >
          {status ? (
            <span
              className={cn(
                "flex items-center gap-1.5 whitespace-nowrap",
                waiting ? "text-amber-600 dark:text-amber-400" : "text-sky-600 dark:text-sky-400",
              )}
            >
              <span
                aria-hidden
                className="size-1.5 rounded-full bg-current motion-safe:animate-pulse"
              />
              {status}
            </span>
          ) : (
            <AudioLinesIcon />
          )}
        </Button>
      }
    />
  );
}
