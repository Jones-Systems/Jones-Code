import type { AccountRoutingPhase, AccountRoutingRule } from "@t3tools/contracts";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useGT } from "gt-react";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import type { RoutingExpiry } from "./settingsModel";

export const routingSelectClass =
  "min-h-8 max-w-full rounded-md border border-input bg-background px-2 text-sm";

export type RoutingPick = {
  readonly id: string;
  readonly label: string;
  readonly blocked?: string;
};

export function RoutingAccountPicks({
  accounts,
  selected,
  onChange,
  ordered = false,
}: {
  readonly accounts: readonly RoutingPick[];
  readonly selected: readonly string[];
  readonly onChange: (selected: readonly string[]) => void;
  readonly ordered?: boolean;
}) {
  const gt = useGT();
  return (
    <div className="flex flex-wrap gap-1.5">
      {accounts.map((account) => {
        const index = selected.indexOf(account.id);
        return (
          <Button
            key={account.id}
            size="xs"
            variant={index >= 0 ? "secondary" : "outline"}
            aria-pressed={index >= 0}
            disabled={index < 0 && account.blocked !== undefined}
            onClick={() =>
              onChange(
                index < 0 ? [...selected, account.id] : selected.filter((id) => id !== account.id),
              )
            }
          >
            {ordered && index >= 0 ? <span className="tabular-nums">{index + 1}.</span> : null}
            {account.label}
            {account.blocked ? (
              <span className="text-muted-foreground"> · {account.blocked}</span>
            ) : null}
          </Button>
        );
      })}
      {accounts.length === 0 ? (
        <p className="text-xs text-muted-foreground">{gt("No accounts are configured.")}</p>
      ) : null}
    </div>
  );
}

export function RoutingPhaseEditor({
  phases,
  picks,
  onChange,
  addPhase,
}: {
  readonly phases: readonly AccountRoutingPhase[];
  readonly picks: (selected: readonly string[]) => readonly RoutingPick[];
  readonly onChange: (phases: readonly AccountRoutingPhase[]) => void;
  readonly addPhase: () => void;
}) {
  const gt = useGT();
  const move = (from: number, to: number) => {
    const next = [...phases];
    const [phase] = next.splice(from, 1);
    if (!phase) return;
    next.splice(to, 0, phase);
    onChange(next);
  };
  return (
    <div className="grid gap-2">
      {phases.map((phase, index) => {
        const update = (patch: Partial<AccountRoutingPhase>) =>
          onChange(phases.map((item) => (item.id === phase.id ? { ...item, ...patch } : item)));
        return (
          <fieldset key={phase.id} className="space-y-2 rounded-md border border-border px-3 pb-3">
            <legend className="px-1 text-xs font-medium">
              {gt("Phase {number}", { number: index + 1 })}
            </legend>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap gap-2">
                <label className="grid gap-1 text-xs text-muted-foreground">
                  {gt("Strategy")}
                  <select
                    className={routingSelectClass}
                    aria-label={gt("Strategy")}
                    value={phase.strategy}
                    onChange={(event) =>
                      update({
                        strategy: event.target.value === "balanced" ? "balanced" : "ordered",
                      })
                    }
                  >
                    <option value="ordered">{gt("Ordered")}</option>
                    <option value="balanced">{gt("Balanced")}</option>
                  </select>
                </label>
                <label className="grid gap-1 text-xs text-muted-foreground">
                  {gt("Advance when all reach")}
                  <select
                    className={routingSelectClass}
                    aria-label={gt("Advance when all reach")}
                    value={phase.until}
                    onChange={(event) =>
                      update({
                        until:
                          event.target.value === "allHitAnyAccountWindowZero"
                            ? "allHitAnyAccountWindowZero"
                            : "allHitWeeklyZero",
                      })
                    }
                  >
                    <option value="allHitWeeklyZero">{gt("Weekly limit")}</option>
                    <option value="allHitAnyAccountWindowZero">{gt("Any account limit")}</option>
                  </select>
                </label>
              </div>
              <div className="flex gap-1">
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt("Move phase {number} up", { number: index + 1 })}
                  disabled={index === 0}
                  onClick={() => move(index, index - 1)}
                >
                  <ArrowUpIcon />
                </Button>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt("Move phase {number} down", { number: index + 1 })}
                  disabled={index === phases.length - 1}
                  onClick={() => move(index, index + 1)}
                >
                  <ArrowDownIcon />
                </Button>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt("Remove phase {number}", { number: index + 1 })}
                  disabled={phases.length === 1}
                  onClick={() => onChange(phases.filter((item) => item.id !== phase.id))}
                >
                  <Trash2Icon />
                </Button>
              </div>
            </div>
            <RoutingAccountPicks
              accounts={picks(phase.accounts)}
              selected={phase.accounts}
              ordered={phase.strategy === "ordered"}
              onChange={(accounts) => update({ accounts })}
            />
          </fieldset>
        );
      })}
      <div>
        <Button size="xs" variant="outline" onClick={addPhase}>
          <PlusIcon />
          {gt("Add phase")}
        </Button>
      </div>
    </div>
  );
}

export function RoutingRuleOptions({
  expiry,
  customExpiry,
  onComplete,
  onExpiryChange,
  onCustomExpiryChange,
  onCompleteChange,
}: {
  readonly expiry: RoutingExpiry;
  readonly customExpiry: string;
  readonly onComplete: AccountRoutingRule["onComplete"];
  readonly onExpiryChange: (expiry: RoutingExpiry) => void;
  readonly onCustomExpiryChange: (value: string) => void;
  readonly onCompleteChange: (value: AccountRoutingRule["onComplete"]) => void;
}) {
  const gt = useGT();
  return (
    <div className="flex flex-wrap items-end gap-3">
      <label className="grid gap-1 text-xs text-muted-foreground">
        {gt("Expires")}
        <select
          className={routingSelectClass}
          aria-label={gt("Expires")}
          value={expiry}
          onChange={(event) => onExpiryChange(event.target.value as RoutingExpiry)}
        >
          <option value="none">{gt("No expiry")}</option>
          <option value="six-hours">{gt("In 6 hours")}</option>
          <option value="tonight">{gt("Tonight (local midnight)")}</option>
          <option value="custom">{gt("Custom ISO time")}</option>
        </select>
      </label>
      {expiry === "custom" ? (
        <label className="grid gap-1 text-xs text-muted-foreground">
          {gt("Expiry with timezone")}
          <Input
            aria-label={gt("Expiry with timezone")}
            value={customExpiry}
            placeholder="2026-12-06T23:00:00-05:00"
            onChange={(event) => onCustomExpiryChange(event.target.value)}
          />
        </label>
      ) : null}
      <label className="grid gap-1 text-xs text-muted-foreground">
        {gt("When drained")}
        <select
          className={routingSelectClass}
          aria-label={gt("When drained")}
          value={onComplete}
          onChange={(event) =>
            onCompleteChange(event.target.value === "hold" ? "hold" : "baseline")
          }
        >
          <option value="baseline">{gt("Fall back to Balanced")}</option>
          <option value="hold">{gt("Hold new launches")}</option>
        </select>
      </label>
    </div>
  );
}
