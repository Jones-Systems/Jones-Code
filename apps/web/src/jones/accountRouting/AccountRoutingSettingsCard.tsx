import type {
  AccountRoutingPhase,
  AccountRoutingRule,
  AgentPinMode,
  AutoRoutingFamily,
  EnvironmentId,
} from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { ChevronDownIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useGT } from "gt-react";

import { SettingsRow, SettingsSection } from "../../components/settings/settingsLayout";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import {
  Menu,
  MenuCheckboxItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../../components/ui/menu";
import { cn } from "../../lib/utils";
import { SettingsDisclosure, SettingsItemRow, SettingsSelect } from "../settings/settingsKit";
import { AccountRoutingPreviewPanel, routingLocalTime } from "./AccountRoutingPreviewPanel";
import {
  RoutingAccountPicks,
  RoutingPhaseEditor,
  RoutingRuleOptions,
  type RoutingPick,
} from "./AccountRoutingPolicyEditor";
import {
  accountRoutingSettingsApi,
  type RoutingAction,
  type RoutingPreview,
  type RoutingStatus,
} from "./settingsApi";
import {
  newRoutingPhase,
  routingAccountKey,
  routingContext,
  routingExpiry,
  routingModels,
  type RoutingAccount,
  type RoutingContext,
  type RoutingExpiry,
} from "./settingsModel";
import { writeRoutingTarget, type RoutingWriteResult } from "./settingsWrites";
import { idleRoutingPreview, routingPreviewQuery, routingStatusQuery } from "./settingsQueries";

type TargetOption = {
  readonly id: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
  readonly contexts: readonly RoutingContext[];
};

export function AccountRoutingSettingsCard({
  family,
  label,
  accounts,
  settings,
  projects,
  environment,
  targets,
  readOnly,
}: {
  readonly family: AutoRoutingFamily;
  readonly label: string;
  readonly accounts: readonly RoutingAccount[];
  readonly settings: UnifiedSettings;
  readonly projects: readonly EnvironmentProject[];
  readonly environment: { readonly id: EnvironmentId; readonly label: string };
  readonly targets: readonly TargetOption[];
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const environmentId = environment.id;
  const statusQuery = routingStatusQuery(environmentId)(family);
  const read = useAtomValue(statusQuery);
  const refreshStatus = useAtomRefresh(statusQuery);
  const [latestWrite, setLatestWrite] = useState<RoutingStatus>();
  const [previewRequested, setPreviewRequested] = useState(false);
  const [selectedProject, setSelectedProject] = useState("");
  const [selectedModel, setSelectedModel] = useState("");
  const [selectedAccounts, setSelectedAccounts] = useState<readonly string[]>([]);
  const [phaseDraft, setPhaseDraft] = useState<{
    readonly revision: number;
    readonly phases: readonly AccountRoutingPhase[];
  }>();
  const phases = phaseDraft?.phases;
  const setPhases = (phases: readonly AccountRoutingPhase[]) =>
    setPhaseDraft((draft) => draft && { ...draft, phases });
  const [expiry, setExpiry] = useState<RoutingExpiry>("none");
  const [customExpiry, setCustomExpiry] = useState("");
  const [expiryError, setExpiryError] = useState(false);
  const [onComplete, setOnComplete] = useState<AccountRoutingRule["onComplete"]>("baseline");
  const [scope, setScope] = useState<readonly EnvironmentId[] | null>([environmentId]);
  const [results, setResults] = useState<readonly RoutingWriteResult[]>([]);
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);

  const observedStatus = AsyncResult.getOrElse(read, () => undefined);
  const status =
    latestWrite &&
    (!observedStatus ||
      latestWrite.revision > observedStatus.revision ||
      (latestWrite.revision === observedStatus.revision &&
        latestWrite.epoch > observedStatus.epoch))
      ? latestWrite
      : observedStatus;
  const canWrite =
    !readOnly && status !== undefined && !read.waiting && !AsyncResult.isFailure(read);
  const active = status?.policy?.rules.find((rule) => rule.id === status.activeRule?.id);
  const project = projects.find((entry) => entry.id === selectedProject) ?? projects[0];
  const models = routingModels(accounts, settings, project);
  const model = models.find((entry) => entry.id === selectedModel)?.id ?? models[0]?.id;
  const context = project && model ? routingContext(settings, project, model) : undefined;
  const previewAtom =
    previewRequested && context
      ? routingPreviewQuery({ environmentId, input: { family, ...context } })
      : idleRoutingPreview;
  const previewRead = useAtomValue(previewAtom);
  const refreshPreview = useAtomRefresh(previewAtom);
  const latestPreview = AsyncResult.getOrElse(previewRead, () => undefined);
  const preview =
    latestPreview?.policyRevision === status?.revision &&
    latestPreview?.familyEpoch === status?.epoch
      ? latestPreview
      : undefined;
  const runPreview = () => (previewRequested ? refreshPreview() : setPreviewRequested(true));
  const currentTarget = { ...environment, connected: true, context };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Refresh the server query when the displayed rule expires.
  useEffect(() => {
    const expiresAt = active?.expiresAt;
    if (!expiresAt) return;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      const delay = Date.parse(expiresAt) - Date.now();
      if (delay > 2_147_483_547) timer = setTimeout(schedule, 2_147_483_547);
      else timer = setTimeout(refreshStatus, Math.max(0, delay + 100));
    };
    schedule();
    return () => clearTimeout(timer);
  }, [active?.expiresAt, refreshStatus]);

  const destinations = targets.filter((target) => scope === null || scope.includes(target.id));
  const destinationLabel =
    scope === null
      ? gt`All environments`
      : destinations.length === 1 && destinations[0]?.id === environmentId
        ? gt`Current environment · ${{ host: environment.label }}`
        : destinations.length === 1
          ? destinations[0]!.label
          : gt`${{ count: destinations.length }} environments selected`;

  const apply = async (action: RoutingAction, fanOut = false, draftRevision?: number) => {
    if (writing.current || !canWrite || !status) return;
    const selected = fanOut
      ? destinations.map((destination) => ({
          ...destination,
          context:
            destination.id === environmentId
              ? context
              : (destination.contexts.find((candidate) => candidate.model === model) ??
                destination.contexts[0]),
        }))
      : [currentTarget];
    if (selected.length === 0) return;

    writing.current = true;
    setBusy(true);
    setResults(selected.map((target) => ({ ...target, state: "applying" })));
    let source: Promise<RoutingPreview | undefined> | undefined;
    const checkSource = () => {
      if (source === undefined) {
        source = context
          ? accountRoutingSettingsApi
              .preview(environmentId, { family, ...context })
              .catch(() => undefined)
          : Promise.resolve(undefined);
      }
      return source;
    };
    await Promise.all(
      selected.map(async (target) => {
        const result = await writeRoutingTarget({
          family,
          target,
          origin: currentTarget,
          originRevision: draftRevision ?? status.revision,
          preview: checkSource,
          syncAccounts: selected.some((destination) => destination.id !== environmentId),
          action,
        });
        setResults((previous) => previous.map((item) => (item.id === result.id ? result : item)));
        if (result.id === environmentId) {
          if (result.state === "applied") {
            setLatestWrite(result.status);
            if (draftRevision !== undefined)
              setPhaseDraft((draft) => draft && { ...draft, revision: result.status.revision });
          }
          if (
            result.state === "applied" ||
            result.state === "conflict" ||
            result.state === "unreachable"
          ) {
            refreshStatus();
            if (previewRequested) refreshPreview();
          }
        }
      }),
    ).finally(() => {
      writing.current = false;
      setBusy(false);
    });
  };

  const keyFor = (id: string) => routingAccountKey(preview, id) ?? id;
  const labelFor = (id: string) => {
    const account = accounts.find((account) => account.id === id || keyFor(account.id) === id);
    return account?.label ?? gt`Saved account ${{ key: id.slice(0, 8) }}`;
  };
  const policy = status?.policy;
  const excluded = new Set(policy?.exclude);
  const accountState = (account: RoutingAccount) =>
    account.state === "enabled"
      ? gt`Enabled`
      : account.state === "disabled"
        ? gt`Disabled`
        : gt`Offline`;
  const accountChoices = (selected: readonly string[]): readonly RoutingPick[] => {
    const picks = new Map<string, RoutingPick>();
    for (const account of accounts) {
      const key = keyFor(account.id);
      const id = selected.includes(key) ? key : account.id;
      const blocked =
        account.state !== "enabled"
          ? accountState(account)
          : excluded.has(key)
            ? gt`Excluded`
            : undefined;
      const existing = picks.get(key);
      if (existing && (existing.blocked === undefined || blocked !== undefined)) continue;
      picks.set(key, { id, label: account.label, ...(blocked === undefined ? {} : { blocked }) });
    }
    return [
      ...picks.values(),
      ...selected
        .filter((id) => ![...picks.values()].some((pick) => pick.id === id))
        .map((id) => ({ id, label: labelFor(id), blocked: gt`Unverified` })),
    ];
  };
  const validAccounts = (selected: readonly string[]) =>
    selected.length > 0 &&
    selected.every((id) =>
      accountChoices(selected).some((pick) => pick.id === id && pick.blocked === undefined),
    );
  const editPhases = () => {
    if (phases) {
      setPhaseDraft(undefined);
      return;
    }
    if (!status) return;
    setPhaseDraft({
      revision: status.revision,
      phases: active?.phases ?? [newRoutingPhase(selectedAccounts)],
    });
    if (active) {
      if (!preview && !previewRead.waiting) runPreview();
      setExpiry(active.expiresAt ? "custom" : "none");
      setCustomExpiry(active.expiresAt ?? "");
      setOnComplete(active.onComplete);
    }
  };
  const canBurn = Boolean(
    status &&
    context &&
    destinations.length &&
    (phases
      ? phases.every((phase) => validAccounts(phase.accounts))
      : validAccounts(selectedAccounts)),
  );
  const burn = () => {
    const value = routingExpiry(expiry, customExpiry);
    setExpiryError(!value.valid);
    if (!value.valid || !canBurn) return;
    const rule = {
      label: phases
        ? active?.label || gt`Account burn-down`
        : gt`Burn down ${{ accounts: selectedAccounts.map(labelFor).join(", ") }}`,
      onComplete,
      ...(value.expiresAt === undefined ? {} : { expiresAt: value.expiresAt }),
    };
    const first = selectedAccounts[0];
    if (phases) {
      void apply({ ...rule, type: "phases", phases }, true, phaseDraft?.revision);
    } else if (first !== undefined) {
      void apply(
        selectedAccounts.length === 1
          ? { ...rule, type: "burn", account: first }
          : { ...rule, type: "phases", phases: [newRoutingPhase(selectedAccounts)] },
        true,
      );
    }
  };

  const enabledRuleAccounts = new Set(
    policy?.rules
      .filter((rule) => rule.enabled)
      .flatMap((rule) => rule.phases.flatMap((phase) => phase.accounts)),
  );
  const exclusionKeys = new Set([
    ...excluded,
    ...(preview?.candidates?.map((entry) => entry.accountKey) ?? []),
  ]);
  const latches = status?.latches.filter((latch) => latch.ruleId === active?.id) ?? [];
  const recordedPhase = active?.phases.findIndex((phase, index) =>
    phase.accounts.some(
      (account) =>
        !latches.some((latch) => latch.phaseIndex === index && latch.accountKey === account),
    ),
  );
  const currentPhase = preview?.ruleId === active?.id ? preview?.phaseIndex : recordedPhase;
  const writeLabel = (result: RoutingWriteResult) => {
    switch (result.state) {
      case "applying":
        return gt`Applying…`;
      case "applied":
        return gt`Applied · revision ${{ revision: result.status.revision }}`;
      case "conflict":
        return result.revision === undefined
          ? gt`Conflict · policy changed`
          : gt`Conflict · revision ${{ revision: result.revision }}`;
      case "unreachable":
        return result.writeIssued ? gt`Unreachable · write outcome unconfirmed` : gt`Unreachable`;
      case "rejected":
        return result.message;
      case "readOnly":
        return gt`Read-only access`;
      case "unsupported":
        return gt`Routing controls unavailable`;
      case "missingContext":
        return gt`No eligible project and model`;
      case "unverifiedAccount":
        return gt`Could not verify the same accounts on both environments`;
    }
  };

  const routingSummary = active
    ? `${
        currentPhase !== null && currentPhase !== undefined && currentPhase >= 0
          ? gt`Phase ${{ number: currentPhase + 1 }} of ${{ total: active.phases.length }}`
          : preview?.reason === "ruleComplete" ||
              (preview === undefined && active.onComplete === "hold")
            ? gt`Rule complete · holding`
            : gt`Rule complete · Balanced fallback`
      } · ${
        active.expiresAt
          ? gt`Expires ${{ time: routingLocalTime(active.expiresAt) }}`
          : gt`No expiry`
      }`
    : gt`New launches spread across enabled accounts.`;
  const readFailed =
    AsyncResult.isFailure(read) || (latestPreview && !preview && !previewRead.waiting);

  return (
    <SettingsSection
      title={gt`${{ family: label }} account routing`}
      aria-label={gt`${{ family: label }} account routing`}
      headerAction={
        status ? (
          <span className="text-xs text-muted-foreground tabular-nums">
            {gt`Epoch #${{ number: status.epoch }}`}
          </span>
        ) : null
      }
    >
      <SettingsRow
        title={gt`Routing`}
        description={routingSummary}
        status={
          readFailed ? (
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span role="alert" className="text-destructive">
                {AsyncResult.isFailure(read)
                  ? (Option.getOrNull(Cause.findErrorOption(read.cause)) ??
                    gt`Could not read the routing policy.`)
                  : gt`The policy changed. Refresh to compare it with the preview.`}
              </span>
              <Button size="xs" variant="outline" onClick={refreshStatus}>
                {gt`Refresh policy`}
              </Button>
            </span>
          ) : !status ? (
            gt`Loading routing policy…`
          ) : null
        }
        control={
          status ? (
            <Badge variant={active ? "warning" : "secondary"}>
              {active?.label || (active ? gt`Account burn-down` : gt`Balanced`)}
            </Badge>
          ) : null
        }
      />
      <SettingsRow
        title={gt`Accounts`}
        description={
          <ul className="flex flex-wrap gap-x-3 gap-y-1" aria-label={gt`Provider accounts`}>
            {accounts.map((account) => (
              <li
                key={account.id}
                className={cn(
                  "inline-flex items-center gap-1.5 before:size-1.5 before:shrink-0 before:rounded-full",
                  account.state === "enabled"
                    ? "text-foreground before:bg-success"
                    : account.state === "disabled"
                      ? "before:bg-muted-foreground/40"
                      : "before:bg-warning",
                )}
              >
                {account.label} · {accountState(account)}
              </li>
            ))}
          </ul>
        }
      />

      <fieldset
        disabled={busy || !canWrite}
        className="min-w-0 *:not-first:border-t *:not-first:border-border/50"
      >
        <SettingsRow
          title={phases ? gt`Burn-down phases` : gt`Burn-down preset`}
          description={
            phases
              ? gt`Drain each phase in turn before moving to the next.`
              : gt`Pick accounts in the order they should be drained first.`
          }
          control={
            <Button size="xs" variant="ghost" onClick={editPhases}>
              {phases ? gt`Use preset` : gt`Edit phases`}
            </Button>
          }
        >
          {phases ? (
            <RoutingPhaseEditor
              phases={phases}
              picks={accountChoices}
              onChange={setPhases}
              addPhase={() => setPhases([...phases, newRoutingPhase([], phases)])}
            />
          ) : (
            <div className="pt-2 pb-2">
              <RoutingAccountPicks
                accounts={accountChoices(selectedAccounts)}
                selected={selectedAccounts}
                onChange={setSelectedAccounts}
                ordered
              />
            </div>
          )}
        </SettingsRow>
        <RoutingRuleOptions
          expiry={expiry}
          customExpiry={customExpiry}
          onComplete={onComplete}
          expiryError={expiryError ? gt`Enter a future ISO timestamp with a timezone.` : undefined}
          onExpiryChange={(value) => {
            setExpiry(value);
            setExpiryError(false);
          }}
          onCustomExpiryChange={(value) => {
            setCustomExpiry(value);
            setExpiryError(false);
          }}
          onCompleteChange={setOnComplete}
        />
        <SettingsRow
          title={gt`Apply`}
          description={gt`Write this rule to the chosen environments, or return them to Balanced.`}
          status={
            results.length > 0 ? (
              <ul role="status" className="mt-1 grid max-w-md gap-0.5">
                {results.map((result) => (
                  <li
                    key={result.id}
                    className="flex flex-wrap items-baseline justify-between gap-x-3"
                  >
                    <span className="text-foreground">{result.label}</span>
                    <span
                      className={
                        result.state === "applied" || result.state === "applying"
                          ? "text-muted-foreground"
                          : "text-destructive"
                      }
                    >
                      {writeLabel(result)}
                    </span>
                  </li>
                ))}
              </ul>
            ) : null
          }
          control={
            <div className="flex flex-wrap items-center gap-2 @min-[32rem]/settings-row:justify-end">
              <Menu>
                <MenuTrigger
                  render={<Button size="sm" variant="outline" />}
                  aria-label={gt`Apply to ${{ destination: destinationLabel }}`}
                  disabled={busy || readOnly}
                >
                  <span className="max-w-48 truncate">{destinationLabel}</span>
                  <ChevronDownIcon className="opacity-70" />
                </MenuTrigger>
                <MenuPopup align="end">
                  <MenuCheckboxItem
                    checked={scope === null}
                    closeOnClick={false}
                    onCheckedChange={(checked) => setScope(checked ? null : [environmentId])}
                  >
                    {gt`All environments`}
                  </MenuCheckboxItem>
                  <MenuSeparator />
                  {targets.map((target) => (
                    <MenuCheckboxItem
                      key={target.id}
                      checked={scope === null || scope.includes(target.id)}
                      closeOnClick={false}
                      onCheckedChange={(checked) => {
                        const next = new Set(destinations.map((destination) => destination.id));
                        if (checked) next.add(target.id);
                        else next.delete(target.id);
                        setScope([...next]);
                      }}
                    >
                      {target.label}
                      {target.id === environmentId ? gt` · Current` : null}
                      {!target.connected ? gt` · Offline` : null}
                    </MenuCheckboxItem>
                  ))}
                </MenuPopup>
              </Menu>
              <Button
                size="sm"
                variant="outline"
                disabled={destinations.length === 0 || busy || readOnly}
                onClick={() => void apply({ type: "off" }, true)}
              >
                {gt`Off / Reset to Balanced`}
              </Button>
              <Button size="sm" disabled={!canBurn || busy || readOnly} onClick={burn}>
                {phases ? gt`Apply phases` : gt`Burn down account`}
              </Button>
            </div>
          }
        />
      </fieldset>

      <AccountRoutingPreviewPanel
        projects={projects}
        projectId={project?.id ?? ""}
        selectProject={setSelectedProject}
        models={models}
        model={model ?? ""}
        selectModel={setSelectedModel}
        run={runPreview}
        preview={preview}
        accounts={accounts}
        pending={previewRead.waiting}
        busy={busy}
        error={
          AsyncResult.isFailure(previewRead)
            ? (Option.getOrNull(Cause.findErrorOption(previewRead.cause)) ??
              gt`Could not preview the next launch.`)
            : undefined
        }
      />

      {status ? (
        <SettingsDisclosure title={gt`Exclusions and agent pins · ${{ host: environment.label }}`}>
          <fieldset
            disabled={busy || !canWrite}
            className="min-w-0 *:not-first:border-t *:not-first:border-border/50"
          >
            <SettingsItemRow
              inset
              title={gt`Agent pins`}
              description={gt`Whether a thread pinned to one account keeps it while a rule is active.`}
              control={
                <SettingsSelect<AgentPinMode>
                  label={gt`Agent pins`}
                  value={policy?.agentPins ?? "honor"}
                  className="sm:w-64"
                  options={[
                    ["honor", gt`Honor explicit agent pins`],
                    ["reroute_during_rules", gt`Reroute agent pins during active rules`],
                    ...(policy?.agentPins === "always_reroute"
                      ? ([["always_reroute", gt`Always reroute agent pins`]] as const)
                      : []),
                  ]}
                  onChange={(agentPins) =>
                    void apply({
                      type: "replace",
                      agentPins,
                      exclude: policy?.exclude ?? [],
                      rules: policy?.rules ?? [],
                    })
                  }
                />
              }
            />
            {active ? (
              <SettingsItemRow
                inset
                title={gt`Rule latches`}
                description={gt`Let accounts that already reached their limit join this rule again.`}
                control={
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy || readOnly}
                    onClick={() => void apply({ type: "rearm", ruleId: active.id })}
                  >
                    {gt`Rearm latches`}
                  </Button>
                }
              />
            ) : null}
            <SettingsItemRow
              inset
              title={gt`Exclude from automatic routing`}
              description={
                preview?.candidates === undefined
                  ? gt`Run preview to identify accounts for exclusions.`
                  : undefined
              }
            >
              {exclusionKeys.size > 0 ? (
                <ul className="grid gap-x-4 gap-y-1.5 pt-2 text-xs sm:grid-cols-2">
                  {[...exclusionKeys].map((key) => (
                    <li key={key} className="min-w-0">
                      <label className="flex min-h-6 items-center gap-2">
                        <Checkbox
                          checked={excluded.has(key)}
                          disabled={busy || readOnly || enabledRuleAccounts.has(key)}
                          onCheckedChange={(checked) =>
                            void apply({
                              type: "exclude",
                              accounts: checked
                                ? [...excluded, key]
                                : [...excluded].filter((id) => id !== key),
                            })
                          }
                        />
                        <span className="min-w-0 truncate">{labelFor(key)}</span>
                        {enabledRuleAccounts.has(key) ? (
                          <span className="shrink-0 text-muted-foreground">
                            {gt`In an enabled rule`}
                          </span>
                        ) : null}
                      </label>
                    </li>
                  ))}
                </ul>
              ) : null}
            </SettingsItemRow>
          </fieldset>
        </SettingsDisclosure>
      ) : null}
    </SettingsSection>
  );
}
