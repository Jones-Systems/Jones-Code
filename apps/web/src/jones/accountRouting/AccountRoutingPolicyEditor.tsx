import type { AccountRoutingPhase, AccountRoutingRule } from "@t3tools/contracts";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useGT } from "gt-react";

import { SettingsRow } from "../../components/settings/settingsLayout";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import { SettingsBleedList, SettingsSelect } from "../settings/settingsKit";
import type { RoutingExpiry } from "./settingsModel";

export type RoutingPick = {
  readonly id: string;
  readonly label: string;
  readonly blocked?: string;
};

/** Accounts as toggles in the shared segmented style; the order picked is the drain order. */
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
  if (accounts.length === 0) {
    return <p className="text-xs text-muted-foreground">{gt`No accounts are configured.`}</p>;
  }
  return (
    <ToggleGroup
      multiple
      variant="default"
      size="segmented"
      aria-label={gt`Accounts`}
      className="max-w-full flex-wrap"
      value={[...selected]}
      onValueChange={(values) => {
        // Keep the existing order and append a newly pressed account at the end.
        const kept = selected.filter((id) => values.includes(id));
        const added = values.filter((id) => !selected.includes(id));
        onChange([...kept, ...added]);
      }}
    >
      {accounts.map((account) => {
        const index = selected.indexOf(account.id);
        return (
          <Toggle
            key={account.id}
            value={account.id}
            variant="outline"
            disabled={index < 0 && account.blocked !== undefined}
          >
            {ordered && index >= 0 ? (
              <span className="tabular-nums text-muted-foreground">{index + 1}.</span>
            ) : null}
            {account.label}
            {account.blocked ? (
              <span className="text-muted-foreground"> · {account.blocked}</span>
            ) : null}
          </Toggle>
        );
      })}
    </ToggleGroup>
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
    <SettingsBleedList>
      {phases.map((phase, index) => {
        const update = (patch: Partial<AccountRoutingPhase>) =>
          onChange(phases.map((item) => (item.id === phase.id ? { ...item, ...patch } : item)));
        return (
          <fieldset key={phase.id} className="min-w-0 space-y-2 px-3 py-2.5 sm:px-4">
            <legend className="sr-only">{gt`Phase ${{ number: index + 1 }}`}</legend>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span aria-hidden="true" className="me-1 text-sm font-medium text-foreground">
                  {gt`Phase ${{ number: index + 1 }}`}
                </span>
                <SettingsSelect<"ordered" | "balanced">
                  label={gt`Strategy`}
                  value={phase.strategy}
                  align="start"
                  options={[
                    ["ordered", gt`Ordered`],
                    ["balanced", gt`Balanced`],
                  ]}
                  onChange={(strategy) => update({ strategy })}
                />
                <SettingsSelect<"allHitWeeklyZero" | "allHitAnyAccountWindowZero">
                  label={gt`Advance when all reach`}
                  value={phase.until}
                  align="start"
                  options={[
                    ["allHitWeeklyZero", gt`Advance at weekly limit`],
                    ["allHitAnyAccountWindowZero", gt`Advance at any account limit`],
                  ]}
                  onChange={(until) => update({ until })}
                />
              </div>
              <div className="flex gap-0.5">
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Move phase ${{ number: index + 1 }} up`}
                  disabled={index === 0}
                  onClick={() => move(index, index - 1)}
                >
                  <ArrowUpIcon />
                </Button>
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Move phase ${{ number: index + 1 }} down`}
                  disabled={index === phases.length - 1}
                  onClick={() => move(index, index + 1)}
                >
                  <ArrowDownIcon />
                </Button>
                <Button
                  size="icon-xs"
                  variant="ghost-destructive"
                  aria-label={gt`Remove phase ${{ number: index + 1 }}`}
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
      <div className="px-3 py-2 sm:px-4">
        <Button size="xs" variant="ghost" onClick={addPhase}>
          <PlusIcon />
          {gt`Add phase`}
        </Button>
      </div>
    </SettingsBleedList>
  );
}

/** Expiry and drained behavior of the rule being applied, as two settings rows. */
export function RoutingRuleOptions({
  expiry,
  customExpiry,
  onComplete,
  expiryError,
  onExpiryChange,
  onCustomExpiryChange,
  onCompleteChange,
}: {
  readonly expiry: RoutingExpiry;
  readonly customExpiry: string;
  readonly onComplete: AccountRoutingRule["onComplete"];
  readonly expiryError?: string | undefined;
  readonly onExpiryChange: (expiry: RoutingExpiry) => void;
  readonly onCustomExpiryChange: (value: string) => void;
  readonly onCompleteChange: (value: AccountRoutingRule["onComplete"]) => void;
}) {
  const gt = useGT();
  return (
    <>
      <SettingsRow
        title={gt`Expires`}
        description={gt`When the rule stops and routing returns to its usual behavior.`}
        status={
          expiryError ? (
            <span role="alert" className="text-destructive">
              {expiryError}
            </span>
          ) : null
        }
        control={
          <div className="flex w-full flex-wrap items-center gap-2 @min-[32rem]/settings-row:w-auto @min-[32rem]/settings-row:justify-end">
            {expiry === "custom" ? (
              <Input
                size="sm"
                className="w-full sm:w-56"
                aria-label={gt`Expiry with timezone`}
                aria-invalid={expiryError !== undefined}
                value={customExpiry}
                placeholder="2026-12-06T23:00:00-05:00"
                onChange={(event) => onCustomExpiryChange(event.target.value)}
              />
            ) : null}
            <SettingsSelect<RoutingExpiry>
              label={gt`Expires`}
              value={expiry}
              options={[
                ["none", gt`No expiry`],
                ["six-hours", gt`In 6 hours`],
                ["tonight", gt`Tonight (local midnight)`],
                ["custom", gt`Custom ISO time`],
              ]}
              onChange={onExpiryChange}
            />
          </div>
        }
      />
      <SettingsRow
        title={gt`When drained`}
        description={gt`What new launches do once every account in the rule is used up.`}
        control={
          <SettingsSelect<AccountRoutingRule["onComplete"]>
            label={gt`When drained`}
            value={onComplete}
            options={[
              ["baseline", gt`Fall back to Balanced`],
              ["hold", gt`Hold new launches`],
            ]}
            onChange={onCompleteChange}
          />
        }
      />
    </>
  );
}
