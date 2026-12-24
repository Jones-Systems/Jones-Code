import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  AccountRoutingPhase,
  AccountRoutingRule,
  AgentPinMode,
  AutoRoutingFamily,
} from "@t3tools/contracts/jones/accountRouting";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { ChevronDownIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useGT } from "gt-react";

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
import { ClaudeBillingSafety } from "./ClaudeBillingSafety";
import { AccountRoutingPreviewPanel, routingLocalTime } from "./AccountRoutingPreviewPanel";
import {
  RoutingAccountPicks,
  RoutingPhaseEditor,
  RoutingRuleOptions,
  routingSelectClass,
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
  manageProviders,
  readOnly,
}: {
  readonly family: AutoRoutingFamily;
  readonly label: string;
  readonly accounts: readonly RoutingAccount[];
  readonly settings: UnifiedSettings;
  readonly projects: readonly EnvironmentProject[];
  readonly environment: { readonly id: EnvironmentId; readonly label: string };
  readonly targets: readonly TargetOption[];
  readonly manageProviders: boolean;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const headingId = useId();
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
        if (result.id === environmentId && family === "claudeAgent") {
          if (read.waiting || previewRead.waiting) return gt`Policy changed. Refreshing…`;
          if (status && !AsyncResult.isFailure(read) && (!previewRequested || preview))
            return gt`Policy changed. Review the refreshed policy and retry.`;
        }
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

  if (!accounts.length && !policy?.billingSafetyAttestations?.length) return null;

  return (
    <section
      aria-labelledby={headingId}
      className="grid gap-4 rounded-lg border border-border bg-card p-4"
    >
      <header className="grid gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id={headingId} className="text-sm font-semibold">
            {gt`${{ family: label }} account routing`}
          </h3>
          {status ? (
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Badge variant={active ? "warning" : "secondary"}>
                {active?.label || (active ? gt`Account burn-down` : gt`Balanced`)}
              </Badge>
              <span className="text-xs text-muted-foreground">
                {gt`Epoch #${{ number: status.epoch }}`}
              </span>
            </div>
          ) : null}
        </div>
        {active ? (
          <p className="text-xs text-muted-foreground">
            {currentPhase !== null && currentPhase !== undefined && currentPhase >= 0
              ? gt`Phase ${{ number: currentPhase + 1 }} of ${{ total: active.phases.length }}`
              : preview?.reason === "ruleComplete" ||
                  (preview === undefined && active.onComplete === "hold")
                ? gt`Rule complete · holding`
                : gt`Rule complete · Balanced fallback`}
            {" · "}
            {active.expiresAt
              ? gt`Expires ${{ time: routingLocalTime(active.expiresAt) }}`
              : gt`No expiry`}
          </p>
        ) : null}
        {AsyncResult.isFailure(read) || (latestPreview && !preview && !previewRead.waiting) ? (
          <div className="flex flex-wrap items-center gap-2">
            <p role="alert" className="text-xs text-destructive">
              {AsyncResult.isFailure(read)
                ? (Option.getOrNull(Cause.findErrorOption(read.cause)) ??
                  gt`Could not read the routing policy.`)
                : gt`The policy changed. Refresh to compare it with the preview.`}
            </p>
            <Button size="xs" variant="outline" onClick={refreshStatus}>
              {gt`Refresh policy`}
            </Button>
          </div>
        ) : !status ? (
          <p className="text-xs text-muted-foreground">{gt`Loading routing policy…`}</p>
        ) : null}
        <ul className="flex flex-wrap gap-1.5" aria-label={gt`Provider accounts`}>
          {accounts.map((account) => (
            <li key={account.id}>
              <Badge variant={account.state === "enabled" ? "outline" : "secondary"}>
                {account.label} · {accountState(account)}
              </Badge>
            </li>
          ))}
        </ul>
      </header>

      <fieldset disabled={busy || !canWrite} className="grid min-w-0 gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-sm font-medium">
            {phases ? gt`Burn-down phases` : gt`Burn-down preset`}
          </h4>
          <Button size="xs" variant="ghost" onClick={editPhases}>
            {phases ? gt`Use preset` : gt`Edit phases`}
          </Button>
        </div>
        {phases ? (
          <RoutingPhaseEditor
            phases={phases}
            picks={accountChoices}
            onChange={setPhases}
            addPhase={() => setPhases([...phases, newRoutingPhase([], phases)])}
          />
        ) : (
          <RoutingAccountPicks
            accounts={accountChoices(selectedAccounts)}
            selected={selectedAccounts}
            onChange={setSelectedAccounts}
            ordered
          />
        )}
        <RoutingRuleOptions
          expiry={expiry}
          customExpiry={customExpiry}
          onComplete={onComplete}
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
        {expiryError ? (
          <p className="text-xs text-destructive">
            {gt`Enter a future ISO timestamp with a timezone.`}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <Menu>
            <MenuTrigger
              render={<Button size="xs" variant="outline" />}
              aria-label={gt`Apply to ${{ destination: destinationLabel }}`}
              disabled={busy || readOnly}
            >
              {destinationLabel}
              <ChevronDownIcon />
            </MenuTrigger>
            <MenuPopup align="start">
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
          <Button size="xs" disabled={!canBurn || busy || readOnly} onClick={burn}>
            {phases ? gt`Apply phases` : gt`Burn down account`}
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={destinations.length === 0 || busy || readOnly}
            onClick={() => void apply({ type: "off" }, true)}
          >
            {gt`Off / Reset to Balanced`}
          </Button>
        </div>
      </fieldset>

      {results.length > 0 ? (
        <ul role="status" className="grid gap-1 rounded-md border border-border px-3 py-2 text-xs">
          {results.map((result) => (
            <li key={result.id} className="flex flex-wrap items-center justify-between gap-2">
              <span>{result.label}</span>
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
      ) : null}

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

      {family === "claudeAgent" && status ? (
        <ClaudeBillingSafety
          accounts={accounts}
          preview={AsyncResult.isFailure(previewRead) ? undefined : preview}
          saved={policy?.billingSafetyAttestations ?? []}
          canWrite={canWrite && manageProviders}
          pending={busy || previewRead.waiting}
          onAction={(action) => void apply(action)}
        />
      ) : null}

      {status ? (
        <details className="border-t border-border pt-3">
          <summary className="cursor-pointer text-xs font-medium">
            {gt`Exclusions and agent pins · ${{ host: environment.label }}`}
          </summary>
          <fieldset disabled={busy || !canWrite} className="grid min-w-0 gap-3 pt-3">
            <div className="flex flex-wrap items-end gap-3">
              <label className="grid gap-1 text-xs text-muted-foreground">
                {gt`Agent pins`}
                <select
                  className={routingSelectClass}
                  aria-label={gt`Agent pins`}
                  value={policy?.agentPins ?? "honor"}
                  onChange={(event) =>
                    void apply({
                      type: "replace",
                      agentPins: event.target.value as AgentPinMode,
                      exclude: policy?.exclude ?? [],
                      rules: policy?.rules ?? [],
                    })
                  }
                >
                  <option value="honor">{gt`Honor explicit agent pins`}</option>
                  <option value="reroute_during_rules">
                    {gt`Reroute agent pins during active rules`}
                  </option>
                  {policy?.agentPins === "always_reroute" ? (
                    <option value="always_reroute">{gt`Always reroute agent pins`}</option>
                  ) : null}
                </select>
              </label>
              {active ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy || readOnly}
                  onClick={() => void apply({ type: "rearm", ruleId: active.id })}
                >
                  {gt`Rearm latches`}
                </Button>
              ) : null}
            </div>
            <div className="grid gap-1.5">
              <p className="text-xs font-medium">{gt`Exclude from automatic routing`}</p>
              {preview?.candidates === undefined ? (
                <p className="text-xs text-muted-foreground">
                  {gt`Run preview to identify accounts for exclusions.`}
                </p>
              ) : null}
              {[...exclusionKeys].map((key) => (
                <label key={key} className="flex items-center gap-2 text-xs">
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
                  {labelFor(key)}
                  {enabledRuleAccounts.has(key) ? (
                    <span className="text-muted-foreground">{gt`In an enabled rule`}</span>
                  ) : null}
                </label>
              ))}
            </div>
          </fieldset>
        </details>
      ) : null}
    </section>
  );
}
