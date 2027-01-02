import { useOptionalReviewState } from "./reviewHooks";
import { useReviewCapabilitiesProbeState } from "./reviewRuntime";
import { useState } from "react";
import { T } from "gt-react";
import { Link } from "@tanstack/react-router";
import { ChevronDownIcon } from "lucide-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { createModelSelection } from "@t3tools/shared/model";
import { Button, InlineButton } from "../../components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../components/ui/collapsible";
import { RefreshIcon } from "../../components/ui/refresh-icon";
import { Switch } from "../../components/ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingsRow,
  SettingsSection,
} from "../../components/settings/settingsLayout";
import { ProviderModelPicker } from "../../components/chat/ProviderModelPicker";
import { TraitsPicker } from "../../components/chat/TraitsPicker";
import { useEnvironment, useEnvironments } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance, selectsPlanAgent } from "../../modelSelection";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  resolveDefaultProviderModelSelection,
  sortProviderInstanceEntries,
} from "../../providerInstances";
import { useAdmission } from "./useAdmission";
import { UnavailableControl } from "./UnavailableControl";
import { ownerLoadMessage } from "./availability";
import { ReportedScreening, ScreeningStatusRow, screeningStatus } from "./ScreeningStatusRow";
import { useEvaluatorProviders } from "./useEvaluatorProviders";
import { useScreeningReceivers } from "./useScreeningReceivers";

const SECTION_TITLE = "Background remote evaluation";

export function RemoteAdmissionConfigurations() {
  const { environments } = useEnvironments();
  return (
    <RemoteAdmissionSettings
      environmentIds={environments.map((environment) => environment.environmentId)}
    />
  );
}

export function RemoteAdmissionSettings({
  environmentIds,
}: {
  readonly environmentIds: readonly EnvironmentId[];
}) {
  const { activity, manageable, elsewhere, refresh } = useScreeningReceivers(environmentIds);
  if (environmentIds.length === 0) return null;
  return (
    <SettingsSection
      title={SECTION_TITLE}
      headerAction={
        <RefreshButton
          reason={
            activity === "saving"
              ? "Saving evaluator settings…"
              : activity === "loading"
                ? "Loading evaluator settings…"
                : null
          }
          onRefresh={refresh}
        />
      }
    >
      {[...manageable, ...elsewhere].map((environmentId) => (
        <Receiver
          key={environmentId}
          environmentId={environmentId}
          manages={manageable.includes(environmentId)}
        />
      ))}
      {elsewhere.length > 0 ? (
        <p className="px-3 py-3 text-xs text-muted-foreground sm:px-4">
          <T>
            To change screening for another computer, open Settings → Connections in that computer's
            app or signed-in browser.
          </T>
        </p>
      ) : null}
    </SettingsSection>
  );
}

interface ReceiverProps {
  readonly environmentId: EnvironmentId;
  readonly manages: boolean;
}

/** A receiver that reports its own status is not polled for owner settings it will refuse. */
function Receiver({ environmentId, manages }: ReceiverProps) {
  const { controller, state: review } = useOptionalReviewState(environmentId);
  const probeState = useReviewCapabilitiesProbeState(environmentId);
  const environment = useEnvironment(environmentId);
  return controller && review && !manages ? (
    <ReportedScreening
      computer={environment?.label ?? environmentId}
      controller={controller}
      phase={environment?.connection.phase}
      review={review}
      probeState={probeState}
    />
  ) : !controller &&
    !manages &&
    (probeState !== null || environment?.connection.phase !== "connected") ? (
    <ScreeningStatusRow
      computer={environment?.label ?? environmentId}
      status={screeningStatus(environment?.connection.phase, null, null, probeState)}
    />
  ) : (
    <EvaluatorConfiguration environmentId={environmentId} manages={manages} />
  );
}

function sameSelection(a: ModelSelection | null | undefined, b: ModelSelection | null | undefined) {
  if (!a || !b) return a === b;
  return (
    a.instanceId === b.instanceId &&
    a.model === b.model &&
    JSON.stringify(a.options ?? []) === JSON.stringify(b.options ?? [])
  );
}

function RefreshButton({ reason, onRefresh }: { reason: string | null; onRefresh: () => void }) {
  return (
    <UnavailableControl label="Refresh" reason={reason}>
      <Button
        size="icon-xs"
        variant="ghost-muted"
        aria-label="Refresh"
        disabled={reason !== null}
        onClick={onRefresh}
      >
        <RefreshIcon size="xs" refreshing={reason !== null} />
      </Button>
    </UnavailableControl>
  );
}

function EvaluatorConfiguration({ environmentId, manages }: ReceiverProps) {
  const {
    snapshot,
    loadFailed,
    loadFailure,
    loading,
    error,
    busy: legacyBusy,
    store,
  } = useAdmission(environmentId);
  const { controller, state: review } = useOptionalReviewState(environmentId);
  const probeState = useReviewCapabilitiesProbeState(environmentId);
  const reviewBlocked = review?.uncertain.size
    ? "Resolve unconfirmed request or access actions in Requests before changing evaluation settings."
    : review?.pending.size
      ? "A request or access decision is being recorded."
      : review?.policyBarrier
        ? "Saving evaluator settings…"
        : null;
  const busy = legacyBusy || reviewBlocked !== null;
  const [draft, setDraft] = useState<ModelSelection | null>(null);
  const environment = useEnvironment(environmentId);
  const settings = useEnvironmentSettings(environmentId);
  const receiver = environment?.label ?? environmentId;
  const providerData = useEvaluatorProviders(environmentId);
  const providersKnown = providerData !== null && environment?.connection.phase === "connected";
  const policyKnown = Boolean(snapshot && !loadFailed && !loading);
  const providers = (providerData ?? EMPTY_SERVER_PROVIDERS).filter(
    (provider) =>
      "supportsRemoteRequestEvaluation" in provider &&
      provider.supportsRemoteRequestEvaluation === true,
  );
  const entries = sortProviderInstanceEntries(
    applyProviderInstanceSettings(deriveProviderInstanceEntries(providers), settings, null),
  );
  const savedSelection = snapshot?.policy.modelSelection ?? null;
  const selected = draft ?? savedSelection ?? resolveDefaultProviderModelSelection(providers, null);
  const modelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    selected?.instanceId,
    selected?.model,
  );
  const activeEntry = entries.find((entry) => entry.instanceId === selected?.instanceId);
  const selectedModel = selected
    ? modelOptions.get(selected.instanceId)?.find((model) => model.slug === selected.model)
    : undefined;
  const available = Boolean(
    providersKnown &&
    activeEntry?.enabled &&
    activeEntry.isAvailable &&
    activeEntry.status === "ready" &&
    selectedModel &&
    !selectedModel.isUnavailable,
  );
  // Save appears only when the shown selection differs from the saved policy.
  const dirty = Boolean(
    selected &&
    ((draft !== null && !sameSelection(draft, savedSelection)) ||
      (snapshot && savedSelection === null && available)),
  );
  const configuredProviders = providerData ?? EMPTY_SERVER_PROVIDERS;
  const configuredModelOptions = getCustomModelOptionsByInstance(settings, configuredProviders);
  const rejectedInstances = sortProviderInstanceEntries(
    applyProviderInstanceSettings(
      deriveProviderInstanceEntries(configuredProviders),
      settings,
      null,
    ),
  ).flatMap((entry) => {
    const provider = entry.snapshot;
    let reason: string;
    if (provider.supportsRemoteRequestEvaluation !== true) {
      reason =
        "Not supported. This instance does not advertise evaluation without tools. Selecting a model for ordinary threads does not enable evaluator support.";
    } else if (provider.availability === "unavailable") {
      reason = `Unavailable.${provider.unavailableReason ? ` ${provider.unavailableReason}` : ""}`;
    } else if (!entry.enabled) {
      reason = "Not enabled.";
    } else if (provider.auth.status === "unauthenticated") {
      reason = `Not signed in.${provider.message ? ` ${provider.message}` : ""}`;
    } else if (entry.status !== "ready") {
      reason = `Status: ${entry.status}.${provider.message ? ` ${provider.message}` : ""}`;
    } else if (
      !configuredModelOptions.get(entry.instanceId)?.some((model) => !model.isUnavailable)
    ) {
      reason = "No available models reported.";
    } else {
      return [];
    }
    return [{ entry, reason }];
  });
  if (loadFailure === "unauthorized" || loadFailure === "unsupported" || !manages) {
    return (
      <ScreeningStatusRow
        computer={receiver}
        status={screeningStatus(environment?.connection.phase, review, { loadFailure }, probeState)}
      />
    );
  }

  // Full explanation for disabled-control tooltips.
  const blocked =
    reviewBlocked ??
    (busy
      ? "Saving evaluator settings…"
      : loadFailed
        ? ownerLoadMessage(loadFailure ?? "other", receiver)
        : !snapshot || loading
          ? "Loading evaluator settings…"
          : !providersKnown
            ? "Provider availability is unknown. Waiting for current provider data from the receiving environment."
            : !available
              ? "Choose an available evaluator model first."
              : null);
  const unavailableModelMessage =
    selected && !available
      ? draft !== null && !sameSelection(draft, savedSelection)
        ? `Selected model ${draft.instanceId} / ${draft.model} is unavailable.`
        : savedSelection !== null
          ? `Saved model ${selected.instanceId} / ${selected.model} is unavailable. No fallback will be saved.`
          : "Choose an available evaluator model first."
      : null;
  // Compact inline status; empty when the controls already say everything.
  const statusText =
    reviewBlocked ??
    (busy
      ? "Saving…"
      : loadFailed
        ? `Owner review is unavailable on ${receiver}. Retrying automatically.`
        : !snapshot
          ? "Loading…"
          : loading
            ? `Checking… Last known: ${snapshot.policy.enabled ? "enabled" : "disabled"}.`
            : !providersKnown
              ? "Provider availability is unknown."
              : unavailableModelMessage);
  const statusId = `evaluator-status-${environmentId}`;
  const save = async (enabled: boolean) => {
    if (!snapshot || !policyKnown || busy || (enabled && !available)) return;
    const saved = selected;
    let savedOk = false;
    const write = async () => {
      savedOk = await store.savePolicy({
        enabled,
        expectedRevision: snapshot.policy.revision,
        modelSelection: saved,
      });
    };
    if (controller) await controller.withPolicyBarrier(write);
    else await write();
    if (savedOk) {
      setDraft((current) => (sameSelection(current, saved) ? null : current));
    }
  };

  const controlsDisabled = busy || !policyKnown || !providersKnown;
  const toggleDisabled = busy || !policyKnown || (!snapshot?.policy.enabled && !available);
  return (
    <>
      <SettingsRow
        title="Evaluate remote requests"
        description={
          <>
            Screens incoming tasks on <bdi>{receiver}</bdi> before they start. Held tasks wait in{" "}
            <Link to="/requests" className="underline underline-offset-2">
              Requests
            </Link>
            .
          </>
        }
        status={
          statusText || error ? (
            <>
              {statusText ? (
                <p id={statusId} role={loadFailed ? "alert" : "status"} className="wrap-anywhere">
                  {statusText}
                </p>
              ) : null}
              {error ? (
                <p role="alert" className="text-destructive">
                  {error}
                </p>
              ) : null}
            </>
          ) : null
        }
        control={
          <UnavailableControl
            label="Evaluate remote requests"
            reason={toggleDisabled ? blocked : null}
          >
            <Switch
              aria-label="Evaluate remote requests"
              {...(statusText ? { "aria-describedby": statusId } : {})}
              checked={snapshot?.policy.enabled ?? false}
              mixed={!policyKnown}
              disabled={toggleDisabled}
              onCheckedChange={(enabled) => {
                void save(enabled);
              }}
            />
          </UnavailableControl>
        }
      />
      <SettingsRow
        title="Evaluator"
        description={
          selected
            ? `Uses ${activeEntry?.displayName ?? (providersKnown ? "an unavailable account" : "an unknown account")}.`
            : "Model that screens incoming tasks."
        }
        status={
          providersKnown && rejectedInstances.length > 0 ? (
            <Collapsible>
              <CollapsibleTrigger render={<InlineButton tone="muted" />}>
                {rejectedInstances.length === 1
                  ? "1 provider unavailable for remote evaluation"
                  : `${rejectedInstances.length} providers unavailable for remote evaluation`}
                <ChevronDownIcon className="size-3 shrink-0" />
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <ul
                  aria-label="Provider instances unavailable for remote evaluation"
                  className="mt-1 space-y-0.5 wrap-anywhere"
                >
                  {rejectedInstances.map(({ entry, reason }) => (
                    <li key={entry.instanceId}>
                      <bdi>{entry.displayName}</bdi> · <bdi>{entry.instanceId}</bdi>: {reason}
                    </li>
                  ))}
                </ul>
              </CollapsiblePanel>
            </Collapsible>
          ) : null
        }
        control={
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
            {selected ? (
              <UnavailableControl
                label="Evaluator model"
                reason={controlsDisabled ? blocked : null}
              >
                <ProviderModelPicker
                  environmentId={environmentId}
                  activeInstanceId={selected.instanceId}
                  model={selected.model}
                  lockedProvider={null}
                  instanceEntries={entries}
                  modelOptionsByInstance={modelOptions}
                  disabled={controlsDisabled}
                  settingLabel="Evaluator model"
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  {...(!providersKnown
                    ? { triggerLabel: `${selected.model} (Availability unknown)` }
                    : !available
                      ? { triggerLabel: `${selected.model} (Unavailable)` }
                      : {})}
                  onInstanceModelChange={(instanceId, model) =>
                    setDraft(
                      selected.instanceId === instanceId && selected.model === model
                        ? selected
                        : { instanceId, model },
                    )
                  }
                />
              </UnavailableControl>
            ) : !policyKnown || !providersKnown ? (
              <UnavailableControl label="Evaluator model" reason={blocked}>
                <Button variant="outline" size="sm" aria-label="Evaluator model" disabled>
                  Availability unknown
                </Button>
              </UnavailableControl>
            ) : (
              <span className="text-sm text-muted-foreground">No supported providers</span>
            )}
            {selected && activeEntry ? (
              <UnavailableControl
                label="Evaluator options"
                reason={controlsDisabled ? blocked : null}
              >
                <TraitsPicker
                  provider={activeEntry.driverKind}
                  models={activeEntry.models}
                  model={selected.model}
                  modelOptions={selected.options ?? []}
                  allowPromptInjectedEffort={false}
                  includePlanAgent={selectsPlanAgent(selected.options)}
                  disabled={controlsDisabled}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  onModelOptionsChange={(options) =>
                    setDraft(createModelSelection(selected.instanceId, selected.model, options))
                  }
                />
              </UnavailableControl>
            ) : null}
            {dirty ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      size="sm"
                      aria-disabled={Boolean(blocked)}
                      {...(statusText ? { "aria-describedby": statusId } : {})}
                      onClick={() => {
                        if (!blocked && snapshot) void save(snapshot.policy.enabled);
                      }}
                    >
                      Save model
                    </Button>
                  }
                />
                {blocked ? <TooltipPopup>{blocked}</TooltipPopup> : null}
              </Tooltip>
            ) : null}
          </div>
        }
      />
    </>
  );
}
