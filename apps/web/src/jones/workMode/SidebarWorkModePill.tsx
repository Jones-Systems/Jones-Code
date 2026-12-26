import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { CheckIcon, CircleAlertIcon, MinusIcon } from "lucide-react";
import { useRef, useState } from "react";

import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { useClientSettings } from "../../hooks/useSettings";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { environmentSession, readEnvironmentScopeAccess } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { cn } from "../../lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { useSettingsWriteDenied } from "./settingsWriteDenied";

const initialConfigsAtom = Atom.family((ids: string) =>
  Atom.make(
    (get) =>
      new Map(
        ids === ""
          ? []
          : ids
              .split("\n")
              .map((id) => [
                id,
                get(environmentSession.initialConfigValueAtom(id as EnvironmentId)),
              ]),
      ),
  ),
);

const DESCRIPTION =
  "Experimental: refreshes idle top-level threads after 55 minutes. Can consume usage; cache savings are not guaranteed.";

export function SidebarWorkModePill() {
  const visible = useClientSettings((settings) => settings.showWorkButton);
  return visible ? <VisibleSidebarWorkModePill /> : null;
}

function VisibleSidebarWorkModePill() {
  const { isReady, environments } = useEnvironments();
  const initialConfigs = useAtomValue(
    initialConfigsAtom(environments.map(({ environmentId }) => environmentId).join("\n")),
  );
  const denied = useSettingsWriteDenied(environments);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "change Work mode",
    reportFailure: false,
  });
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  /** What the next click does after a failed one: repeat it for `targets`, or change all of them. */
  const [retry, setRetry] = useState<{
    enabled: boolean;
    targets: Array<{ environmentId: EnvironmentId; label: string }> | null;
  } | null>(null);
  const targets = environments.map((environment) => {
    const config = environment.serverConfig;
    const unavailable = !environment.entry.enabled
      ? "connection disabled"
      : environment.connection.phase !== "connected"
        ? "not connected"
        : !initialConfigs.get(environment.environmentId) || !config
          ? "settings loading"
          : config.environment.capabilities.workMode !== true ||
              typeof config.settings.workModeEnabled !== "boolean"
            ? "Work unavailable on this server"
            : denied.has(environment.environmentId)
              ? "this connection cannot change its settings"
              : null;
    return { ...environment, unavailable, enabled: config?.settings.workModeEnabled === true };
  });
  const eligible = targets.filter(({ unavailable }) => unavailable === null);
  const enabled = eligible.length > 0 && eligible.every((target) => target.enabled);
  const mixed = eligible.some((target) => target.enabled) && !enabled;
  const nextEnabled = retry?.enabled ?? !enabled;
  const unavailable = !isReady
    ? "Wait for connected environments to load."
    : eligible.length === 0
      ? "Connect an environment that supports Work mode."
      : null;
  const disabled = unavailable !== null || pending;
  const skipped = targets.filter((target) => target.unavailable !== null);
  const limitations = skipped.map((target) => `${target.label}: ${target.unavailable}.`).join(" ");
  const status = pending
    ? "Saving…"
    : [
        error ?? unavailable,
        mixed ? "Work is on for some connected environments." : null,
        limitations,
      ]
        .filter(Boolean)
        .join(" ");

  async function toggle() {
    if (disabled || pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const requested =
      retry?.targets ?? eligible.map(({ environmentId, label }) => ({ environmentId, label }));
    const results = await Promise.allSettled(
      requested.map(async ({ environmentId }) => {
        const target = targets.find((candidate) => candidate.environmentId === environmentId);
        if (!target || target.unavailable !== null) return false;
        if (target.enabled === nextEnabled) return true;
        const access = readEnvironmentScopeAccess(environmentId, AuthSettingsWriteScope);
        if (access.status === "scope_missing" || access.status === "signed_out") return false;
        const result = await updateSettings({
          environmentId,
          input: { patch: { workModeEnabled: nextEnabled } },
        });
        return result._tag === "Success" && result.value.workModeEnabled === nextEnabled;
      }),
    );
    const failed = requested.filter(
      (_, index) => results[index]?.status !== "fulfilled" || results[index].value !== true,
    );
    if (failed.length > 0) {
      const saved = requested.filter((target) => !failed.includes(target));
      setError(
        `Could not save Work mode on ${failed.map(({ label }) => label).join(", ")}.${saved.length > 0 ? ` Saved on ${saved.map(({ label }) => label).join(", ")}.` : ""} Reconnect to confirm the saved state before retrying.`,
      );
      // A failed disable must retry off, even though the remaining state is mixed. A computer that
      // no longer takes the change must not hold the switch in that direction for the others.
      const reachable = failed.some(({ environmentId }) =>
        eligible.some((target) => target.environmentId === environmentId),
      );
      // Nor must one that refused twice: the next click then goes the other way for all of them.
      const refusedAgain = Boolean(retry?.targets) && saved.length === 0;
      setRetry(
        reachable
          ? refusedAgain
            ? { enabled: !nextEnabled, targets: null }
            : { enabled: nextEnabled, targets: failed }
          : null,
      );
    } else {
      setRetry(null);
    }
    pendingRef.current = false;
    setPending(false);
  }

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span className="inline-flex shrink-0">
            <button
              type="button"
              role="switch"
              aria-label="Work mode for all connected environments"
              aria-checked={enabled}
              aria-busy={pending}
              disabled={disabled}
              onClick={() => void toggle()}
              className={cn(
                "relative z-10 inline-flex h-6 shrink-0 items-center gap-1 rounded-full px-2 text-xs font-medium outline-hidden ring-ring transition-colors focus-visible:ring-2 focus-visible:ring-inset disabled:opacity-50 [-webkit-app-region:no-drag]",
                enabled && skipped.length === 0
                  ? "bg-success/20 text-success-foreground ring-1 ring-success/30"
                  : "bg-muted/30 text-muted-foreground hover:bg-muted/60",
                error && "text-destructive",
              )}
            >
              {error || skipped.length > 0 ? (
                <CircleAlertIcon aria-hidden="true" className="size-3" />
              ) : enabled ? (
                <CheckIcon aria-hidden="true" className="size-3" />
              ) : mixed ? (
                <MinusIcon aria-hidden="true" className="size-3" />
              ) : null}
              <span>{pending ? "Work…" : mixed ? "Work · Some" : "Work"}</span>
            </button>
          </span>
        }
      />
      <TooltipPopup side="bottom">
        <div className="max-w-64 space-y-1">
          <p>All connected environments · Work mode {mixed ? "mixed" : enabled ? "on" : "off"}</p>
          {targets.map((target) => (
            <p key={target.environmentId}>
              {target.label}: {target.unavailable ?? (target.enabled ? "on" : "off")}
            </p>
          ))}
          <p>
            {retry?.targets ? "Retry turning" : "Turn"} Work {nextEnabled ? "on" : "off"} for{" "}
            {retry?.targets?.length ?? eligible.length} environments.
          </p>
          <p>{DESCRIPTION}</p>
          {status ? <p>{status}</p> : null}
        </div>
      </TooltipPopup>
      <span className="sr-only" role="status">
        {status}
      </span>
    </Tooltip>
  );
}
